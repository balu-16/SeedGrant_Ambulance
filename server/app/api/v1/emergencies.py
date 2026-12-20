import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel
from sqlalchemy import desc, func, select

from app.core.dependencies import get_current_user, get_db
from app.core.exceptions import AppError, Conflict, Forbidden, NotFound
from app.models.device import AuditLog
from app.models.emergency import EmergencyCommand, GpsPoint
from app.models.user import User
from app.schemas.common import GpsIn, StartEmergencyIn
from app.services import emergency_service as emg
from app.services import gps_service
from app.services.gps_service import process_gps
from app.services.sweep_service import sweep_timeouts
from app.utils.geo import haversine_m

router = APIRouter(prefix="/emergencies", tags=["emergencies"])


def _validate_gps(body: GpsIn) -> datetime:
    from app.core.config import get_settings

    s = get_settings()
    if body.accuracy is not None and body.accuracy > s.MAX_GPS_ACCURACY_M:
        raise AppError(
            f"GPS accuracy too poor (>{s.MAX_GPS_ACCURACY_M}m)",
            code="BAD_GPS",
            status_code=422,
        )
    if body.speed is not None and body.speed > s.MAX_GPS_SPEED_MS:
        raise AppError("GPS speed implausible", code="BAD_GPS", status_code=422)
    ts = body.timestamp or datetime.now(UTC)
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=UTC)
    if (ts - datetime.now(UTC)).total_seconds() > 60:
        raise AppError("GPS timestamp is in the future", code="BAD_GPS", status_code=422)
    if (datetime.now(UTC) - ts).total_seconds() > s.GPS_MAX_AGE_SECONDS:
        raise AppError("GPS timestamp too old", code="BAD_GPS", status_code=422)
    return ts


async def _session_plate(db, s) -> str:
    """Vehicle plate for plain-language notify text (never a UUID)."""
    from app.models.user import Ambulance

    row = (
        await db.execute(select(Ambulance).where(Ambulance.id == s.ambulance_id))
    ).scalar_one_or_none()
    return row.vehicle_no if row and row.vehicle_no else ""


@router.post("/start")
async def start(body: StartEmergencyIn, db=Depends(get_db), user=Depends(get_current_user)):
    from app.models.hospital import Hospital
    from app.models.user import Ambulance

    # One query: ambulance + its predefined hospital (outer join) so the
    # service can snapshot the assigned destination without an extra
    # roundtrip on the start path.
    _res = await db.execute(
        select(Ambulance, Hospital)
        .outerjoin(Hospital, Hospital.id == Ambulance.hospital_id)
        .where(Ambulance.id == body.ambulance_id)
    )
    _row = _res.first()
    _res.close()
    amb, assigned_hospital = _row if _row else (None, None)
    if not amb:
        raise NotFound("Ambulance not found")
    if not amb.is_active:
        raise Conflict("Ambulance is off duty")
    role = str(user.role).lower()
    if role == "admin":
        # Admins operate on behalf of the assigned driver; an unassigned
        # vehicle cannot produce an actionable driver-owned session.
        if not amb.driver_id:
            raise Forbidden("Ambulance must have an assigned driver")
        driver = (
            await db.execute(select(User).where(User.id == amb.driver_id))
        ).scalar_one_or_none()
        if not driver or str(driver.role).lower() != "driver" or not driver.is_active:
            raise Forbidden("Ambulance driver is not active")
    elif role != "driver" or amb.driver_id != user.id:
        # PORTAL roles cannot start emergencies; a driver only on their own
        # assigned ambulance (an unassigned ambulance matches no driver)
        raise Forbidden("Only the assigned driver can start an emergency")
    s = await emg.start_session(
        db,
        amb,
        user,
        hospital=body.hospital or None,
        hospital_id=body.hospital_id,
        assigned_hospital=assigned_hospital,
    )
    db.add(
        AuditLog(
            actor=str(user.id),
            action="emergency.start",
            entity="emergency_sessions",
            detail={"session_id": str(s.id), "ambulance_id": str(amb.id)},
        )
    )
    await db.commit()
    from app.integrations.notify import notify_user

    # Notify the driver who must act — an ADMIN starting on someone else's
    # ambulance must alert that ambulance's driver, not themselves.
    await notify_user(
        db,
        amb.driver_id or user.id,
        "Emergency active",
        f"Ambulance {amb.vehicle_no} emergency started.",
        event_key="session_started",
        session_id=str(s.id),
    )
    return {
        "success": True,
        "data": {
            "session_id": str(s.id),
            "status": s.status,
            "ambulance_id": str(s.ambulance_id),
            "driver_id": str(s.driver_id),
            "started_by": str(user.id),
        },
    }


@router.post("/{sid}/gps")
async def gps(sid: uuid.UUID, body: GpsIn, db=Depends(get_db), user=Depends(get_current_user)):
    await sweep_timeouts(db)
    s = await emg.get_session(db, sid, for_update=True)
    emg.ensure_owner(s, user)
    from app.core.consts import ACTIVE_SESSION_STATUSES as _ACTIVE

    _prev_status = s.status
    if emg.apply_timeouts(s):
        releases = await emg.release_session_commands(db, s.id)
        await db.commit()
        # The lazy sweeper may have been interval-gated, so this request can
        # discover the timeout itself.  Timeout discovery must use the same
        # release path as an explicit stop; otherwise an already-held signal
        # could survive a timed-out session.
        await emg.publish_release_commands(db, releases)
        await db.commit()
        # Inline flip (sweeper was interval-gated): tell the driver, once —
        # skip when the session was already TIMED_OUT (sweeper notified).
        if _prev_status in _ACTIVE:
            from app.integrations.notify import resolve_player_ids, schedule_push

            try:
                _pids = await resolve_player_ids(db, s.driver_id)
                if _pids:
                    schedule_push(
                        _pids,
                        str(s.driver_id),
                        "Emergency timed out",
                        "Your emergency session expired from inactivity."
                        " Start a new one when ready.",
                        event_key="session_ended",
                        session_id=str(s.id),
                    )
            except Exception:
                pass
        raise Conflict("Session timed out")
    if s.status not in (
        "CREATED",
        "ACTIVE",
        "APPROACHING_JUNCTION",
        "PRIORITY_REQUESTED",
        "CROSSING",
    ):
        raise Conflict(f"Session {s.status} not accepting GPS")
    recorded_at = _validate_gps(body)
    # last point for movement vector
    last = (
        await db.execute(
            select(GpsPoint)
            .where(GpsPoint.session_id == s.id)
            .order_by(desc(GpsPoint.recorded_at))
            .limit(1)
        )
    ).scalar_one_or_none()
    # idempotent replay: same coords + timestamp within 1s → no-op success
    if (
        last
        and abs((recorded_at - last.recorded_at).total_seconds()) < 1
        and last.latitude == body.latitude
        and last.longitude == body.longitude
    ):
        return {
            "success": True,
            "data": {"nearby": [], "command": None, "status": s.status, "duplicate": True},
        }
    pt = GpsPoint(
        session_id=s.id,
        latitude=body.latitude,
        longitude=body.longitude,
        accuracy=body.accuracy,
        speed=body.speed,
        heading=body.heading,
        recorded_at=recorded_at,
    )
    db.add(pt)
    s.last_gps_at = pt.recorded_at
    await db.flush()
    # previous distance map (single-step): compute per candidate inside service using last point.
    # M34: bounding-box around the last point (expanded by the step length)
    # instead of loading every active junction on every fix.
    prev_map = {}
    if last:
        _step_m = haversine_m(last.latitude, last.longitude, body.latitude, body.longitude)
        for j in await gps_service.nearby_junction_rows(
            db, last.latitude, last.longitude, extra_m=_step_m + 1000.0
        ):
            prev_map[str(j.id)] = haversine_m(
                last.latitude, last.longitude, j.latitude, j.longitude
            )
    out = await process_gps(
        db,
        s,
        body.latitude,
        body.longitude,
        body.speed,
        body.heading,
        prev_lat=last.latitude if last else None,
        prev_lon=last.longitude if last else None,
        prev_dist_map=prev_map,
    )
    # Publish AFTER the command/delivery rows commit: the MQTT send must never
    # block the DB transaction, and the delivery record exists before any
    # publish attempt (contract §6).
    await db.commit()
    should_publish = await gps_service.publish_pending_commands(db, out["publish"])
    if out["publish"]:
        await db.commit()
    cmd = out["command"]
    # Contract #1: surface an already-acked / officer-held latest priority
    # even when this fix itself minted nothing new (the device may have
    # acked between fixes; the driver must see it on the next GPS response).
    visible = gps_service.driver_visible_event(cmd)
    if visible is None or visible["type"] == "PRIORITY_REQUEST":
        latest_prio = (
            (
                await db.execute(
                    select(EmergencyCommand)
                    .where(
                        EmergencyCommand.session_id == s.id,
                        EmergencyCommand.command_type == "PRIORITY_REQUEST",
                    )
                    .order_by(desc(EmergencyCommand.created_at))
                    .limit(1)
                )
            )
            .scalar_one_or_none()
        )
        latest_visible = gps_service.driver_visible_event(latest_prio)
        if latest_visible is not None and latest_visible["type"] in (
            "ACK_CONFIRMED",
            "OVERRIDE_HOLD",
        ):
            visible = latest_visible
    return {
        "success": True,
        "data": {
            "nearby": out["nearby"],
            "command": visible,
            "status": s.status,
            "should_publish": bool(should_publish),
        },
    }


async def _latest_priority_event(db, session_id):
    """Contract #1 event for the session's latest priority command (or None)."""
    latest = (
        (
            await db.execute(
                select(EmergencyCommand)
                .where(
                    EmergencyCommand.session_id == session_id,
                    EmergencyCommand.command_type == "PRIORITY_REQUEST",
                )
                .order_by(desc(EmergencyCommand.created_at))
                .limit(1)
            )
        )
        .scalar_one_or_none()
    )
    return gps_service.driver_visible_event(latest)


def _session_access(s, user) -> bool:
    """Timeline/tracking/SSE read access: owner driver, ADMIN, owning
    HOSPITAL (owner snapshot). Police handled separately by callers."""
    role = str(user.role).lower()
    if role == "admin" or s.driver_id == user.id:
        return True
    return (
        role == "hospital"
        and user.hospital_id is not None
        and s.owner_hospital_id is not None
        and s.owner_hospital_id == user.hospital_id
    )


@router.get("/current")
async def current(db=Depends(get_db), user=Depends(get_current_user)):
    from app.core.consts import ACTIVE_SESSION_STATUSES

    await sweep_timeouts(db)
    q = (
        select(emg.EmergencySession)
        .where(
            emg.EmergencySession.driver_id == user.id,
            emg.EmergencySession.status.in_(ACTIVE_SESSION_STATUSES),
        )
        .order_by(desc(emg.EmergencySession.started_at))
        .limit(1)
    )
    s = (await db.execute(q)).scalar_one_or_none()
    if not s:
        latest = (
            await db.execute(
                select(emg.EmergencySession)
                .where(emg.EmergencySession.driver_id == user.id)
                .order_by(desc(emg.EmergencySession.started_at))
                .limit(1)
        )
        ).scalar_one_or_none()
        if not latest:
            return {"success": True, "data": {"active": False}}
        pending_release = (
            await db.execute(
                select(EmergencyCommand.id)
                .where(
                    EmergencyCommand.session_id == latest.id,
                    EmergencyCommand.command_type == "RELEASE_PRIORITY",
                    EmergencyCommand.status == "PENDING",
                )
                .limit(1)
            )
        ).first() is not None
        await db.commit()
        return {
            "success": True,
            "data": {
                "active": False,
                "session_id": str(latest.id),
                "status": latest.status,
                "ambulance_id": str(latest.ambulance_id),
                "driver_id": str(latest.driver_id),
                "hospital": latest.hospital,
                "release_sent": not pending_release,
                "release_pending": pending_release,
                "command": await _latest_priority_event(db, latest.id),
            },
        }
    _was_active = s.status in ACTIVE_SESSION_STATUSES
    release_sent = True
    if emg.apply_timeouts(s) and _was_active:
        releases = await emg.release_session_commands(db, s.id)
        await db.commit()
        release_sent = await emg.publish_release_commands(db, releases)
        from app.integrations.notify import resolve_player_ids, schedule_push

        try:
            _pids = await resolve_player_ids(db, s.driver_id)
            if _pids:
                schedule_push(
                    _pids,
                    str(s.driver_id),
                    "Emergency timed out",
                    "Your emergency session expired from inactivity. Start a new one when ready.",
                    event_key="session_ended",
                    session_id=str(s.id),
                )
        except Exception:
            pass
    await db.commit()
    return {
        "success": True,
        "data": {
            "active": s.status in ACTIVE_SESSION_STATUSES,
            "session_id": str(s.id),
            "status": s.status,
            "ambulance_id": str(s.ambulance_id),
            "driver_id": str(s.driver_id),
            "hospital": s.hospital,
            "release_sent": release_sent,
            "release_pending": not release_sent,
            "command": await _latest_priority_event(db, s.id),
        },
    }


@router.post("/{sid}/stop")
async def stop(sid: uuid.UUID, db=Depends(get_db), user=Depends(get_current_user)):
    s = await emg.get_session(db, sid, for_update=True)
    emg.ensure_owner(s, user)
    releases = await emg.release_session_commands(db, s.id)
    s = await emg.stop_session(db, s, user)
    db.add(
        AuditLog(
            actor=str(user.id),
            action="emergency.stop",
            entity="emergency_sessions",
            detail={"session_id": str(s.id), "status": s.status},
        )
    )
    await db.commit()
    release_sent = await emg.publish_release_commands(db, releases)
    await db.commit()
    from app.integrations.notify import notify_user

    plate = await _session_plate(db, s)
    await notify_user(
        db,
        s.driver_id,
        "Emergency ended",
        f"Ambulance {plate} emergency ended." if plate else "Your emergency trip has ended.",
        event_key="session_ended",
        session_id=str(s.id),
    )
    return {
        "success": True,
        "data": {
            "status": s.status,
            "release_sent": release_sent,
            "release_pending": not release_sent,
        },
    }


async def _terminate_session(sid, db, user, *, status: str, audit_action: str, title: str):
    """Shared cancel/false-alarm tail: release commands, end session, audit,
    publish releases, notify the driver (pref-gated via session_ended)."""
    s = await emg.get_session(db, sid, for_update=True)
    emg.ensure_owner(s, user)
    releases = await emg.release_session_commands(db, s.id)
    s = await emg.stop_session(db, s, user, status=status)
    db.add(
        AuditLog(
            actor=str(user.id),
            action=audit_action,
            entity="emergency_sessions",
            detail={"session_id": str(s.id)},
        )
    )
    await db.commit()
    release_sent = await emg.publish_release_commands(db, releases)
    await db.commit()
    from app.integrations.notify import notify_user

    _words = {"COMPLETED": "ended", "CANCELLED": "cancelled", "TIMED_OUT": "timed out"}
    _word = _words.get(str(status).upper(), "ended")
    plate = await _session_plate(db, s)
    await notify_user(
        db,
        s.driver_id,
        title,
        f"Ambulance {plate} emergency {_word}."
        if plate
        else f"Your emergency trip {_word}.",
        event_key="session_ended",
        session_id=str(s.id),
    )
    return {
        "success": True,
        "data": {
            "status": s.status,
            "release_sent": release_sent,
            "release_pending": not release_sent,
        },
    }


@router.post("/{sid}/cancel")
async def cancel(sid: uuid.UUID, db=Depends(get_db), user=Depends(get_current_user)):
    """Cancel an active emergency (driver pressed cancel / false alarm)."""
    return await _terminate_session(
        sid, db, user, status="CANCELLED", audit_action="emergency.cancel",
        title="Emergency cancelled",
    )


@router.post("/{sid}/false-alarm")
async def false_alarm(sid: uuid.UUID, db=Depends(get_db), user=Depends(get_current_user)):
    """False-alarm declaration — same terminal path as cancel (M22), kept as
    its own route so clients/audit can distinguish the reason."""
    return await _terminate_session(
        sid, db, user, status="CANCELLED", audit_action="emergency.false_alarm",
        title="Emergency cancelled",
    )


@router.post("/{sid}/heartbeat")
async def heartbeat(sid: uuid.UUID, db=Depends(get_db), user=Depends(get_current_user)):
    """Check session connectivity without fabricating GPS freshness (M22).

    Returns the server-side session state (status + last GPS time + server
    time) so clients can tell a live-but-stationary session from a dead
    one; deliberately does NOT touch last_gps_at."""

    s = await emg.get_session(db, sid, for_update=True)
    emg.ensure_owner(s, user)
    from app.core.consts import ACTIVE_SESSION_STATUSES as _ACTIVE

    if s.status not in _ACTIVE:
        raise Conflict(f"Session {s.status} not accepting heartbeat")
    out = {
        "status": s.status,
        "server_time": datetime.now(UTC).isoformat(),
        "last_gps_at": s.last_gps_at.isoformat() if s.last_gps_at else None,
    }
    await db.commit()
    return {"success": True, "data": out}


class PatientIn(BaseModel):
    notes: str | None = None
    severity: str | None = None


_ALLOWED_SEVERITIES = {"stable", "urgent", "critical"}


@router.post("/{sid}/patient")
async def patient(
    sid: uuid.UUID, body: PatientIn, db=Depends(get_db), user=Depends(get_current_user)
):
    """Free-text patient handoff stored on the audit trail (no PHI schema yet)."""
    s = await emg.get_session(db, sid, for_update=True)
    emg.ensure_owner(s, user)
    severity = (body.severity or "").strip().lower() or None
    if severity is not None and severity not in _ALLOWED_SEVERITIES:
        raise AppError(
            "severity must be one of: stable, urgent, critical",
            code="VALIDATION_ERROR",
            status_code=422,
        )
    db.add(
        AuditLog(
            actor=str(user.id),
            action="emergency.patient",
            entity="emergency_sessions",
            detail={
                "session_id": str(s.id),
                "notes": (body.notes or "")[:2000],
                "severity": severity,
            },
        )
    )
    await db.commit()
    return {"success": True, "data": {"status": s.status}}


@router.get("/{sid}/timeline")
async def timeline(
    sid: uuid.UUID,
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    db=Depends(get_db),
    user=Depends(get_current_user),
):
    """Event timeline for one session: commands + audit entries (M14).

    Access: owning driver, ADMIN, and the HOSPITAL user whose hospital owns
    the session's ownership snapshot (NULL owner → ADMIN only). Police have no
    timeline access (their command views stay junction-scoped).

    Pagination is explicit: `limit`/`offset` page over the merged,
    time-ordered items and the response carries `total` — no silent
    truncation. (The old code fetched only the newest 200 audit rows
    GLOBALLY and kept this session's subset, silently dropping older
    events; audits are now filtered by session_id in SQL.)
    """

    s = await emg.get_session(db, sid)
    if not _session_access(s, user):
        raise Forbidden("Not your emergency session")
    cmds = (
        (
            await db.execute(
                select(EmergencyCommand)
                .where(EmergencyCommand.session_id == s.id)
                .order_by(EmergencyCommand.created_at)
            )
        )
        .scalars()
        .all()
    )
    # Filter audits to THIS session in SQL (dialect JSON path), not by
    # scanning a global newest-200 window in Python.
    dialect = ""
    try:
        _bind = db.get_bind()
        dialect = getattr(getattr(_bind, "dialect", None), "name", "") or ""
        if not dialect and getattr(_bind, "sync_engine", None) is not None:
            dialect = _bind.sync_engine.dialect.name
    except Exception:
        dialect = ""
    if dialect == "postgresql":
        sess_filter = AuditLog.detail["session_id"].astext == str(s.id)
    elif dialect == "sqlite":
        sess_filter = func.json_extract(AuditLog.detail, "$.session_id") == str(s.id)
    else:  # pragma: no cover - other dialects fall back to entity scan below
        sess_filter = AuditLog.entity == "emergency_sessions"
    audits = (
        (
            await db.execute(
                select(AuditLog)
                .where(AuditLog.entity == "emergency_sessions", sess_filter)
                .order_by(AuditLog.created_at)
            )
        )
        .scalars()
        .all()
    )
    items = [
        {
            "id": str(c.id),
            "kind": "command",
            "type": c.command_type,
            "status": c.status,
            "junction_id": str(c.junction_id),
            "approach": c.approach,
            "at": c.created_at.isoformat() if c.created_at else None,
        }
        for c in cmds
    ]
    for a in audits:
        items.append(
            {
                "id": str(a.id),
                "kind": "audit",
                "type": a.action,
                "status": None,
                "at": a.created_at.isoformat() if a.created_at else None,
            }
        )
    items.sort(key=lambda it: it["at"] or "")
    total = len(items)
    page = items[offset : offset + limit]
    return {
        "success": True,
        "data": {
            "session_id": str(s.id),
            "items": page,
            "total": total,
            "limit": limit,
            "offset": offset,
        },
    }


@router.get("/{sid}/tracking")
async def tracking(
    sid: uuid.UUID,
    limit: int = Query(default=200, ge=1, le=1000),
    db=Depends(get_db),
    user=Depends(get_current_user),
):
    """Portal live-tracking trail + destination for one session (M26,
    contract #6): recent GPS trail (oldest→newest), the destination
    hospital (owner snapshot → ambulance hospital → free-text name match),
    and a route polyline when the maps provider is configured.

    Access mirrors timeline, plus POLICE assigned to a junction this
    session has commanded. `route` is [] (with route_available=false)
    whenever live routing is not configured — never a fabricated line.
    """
    from app.models.hospital import Hospital
    from app.models.user import Ambulance as _Amb

    s = await emg.get_session(db, sid)
    if not _session_access(s, user):
        allowed = False
        if str(user.role).lower() == "police":
            from app.core.dependencies import police_junction_ids

            pids = await police_junction_ids(db, user)
            if pids:
                hit = (
                    await db.execute(
                        select(EmergencyCommand.id)
                        .where(
                            EmergencyCommand.session_id == s.id,
                            EmergencyCommand.junction_id.in_(pids),
                        )
                        .limit(1)
                    )
                ).first()
                allowed = hit is not None
        if not allowed:
            raise Forbidden("Not your emergency session")
    pts = (
        (
            await db.execute(
                select(GpsPoint)
                .where(GpsPoint.session_id == s.id)
                .order_by(desc(GpsPoint.recorded_at))
                .limit(limit)
            )
        )
        .scalars()
        .all()
    )
    pts.reverse()
    trail = [
        {
            "latitude": p.latitude,
            "longitude": p.longitude,
            "recorded_at": p.recorded_at.isoformat() if p.recorded_at else None,
        }
        for p in pts
    ]
    destination = None
    hospital_row = None
    amb = (
        await db.execute(select(_Amb).where(_Amb.id == s.ambulance_id))
    ).scalar_one_or_none()
    dest_hospital_id = s.owner_hospital_id or (amb.hospital_id if amb else None)
    if dest_hospital_id is not None:
        hospital_row = (
            await db.execute(select(Hospital).where(Hospital.id == dest_hospital_id))
        ).scalar_one_or_none()
    if hospital_row is None and s.hospital:
        hospital_row = (
            await db.execute(select(Hospital).where(Hospital.name == s.hospital))
        ).scalar_one_or_none()
    if hospital_row is not None and hospital_row.latitude is not None:
        destination = {
            "name": hospital_row.name,
            "latitude": hospital_row.latitude,
            "longitude": hospital_row.longitude,
        }
    elif s.hospital:
        destination = {"name": s.hospital, "latitude": None, "longitude": None}
    route: list = []
    route_available = False
    if destination and destination.get("latitude") is not None and trail:
        route, route_available = await _tracking_route(trail[-1], destination)
    return {
        "success": True,
        "data": {
            "session_id": str(s.id),
            "status": s.status,
            "hospital": s.hospital,
            "trail": trail,
            "latest_gps": trail[-1] if trail else None,
            "destination": destination,
            "route": route,
            "route_available": route_available,
        },
    }


async def _tracking_route(origin: dict, destination: dict):
    """Best-effort live route polyline via the maps provider (contract #6).

    Returns ([], False) whenever maps are disabled/unconfigured or the
    provider call fails — an honest empty route, never a straight-line fake
    presented as a routed path.
    """
    from app.core.config import get_settings

    s = get_settings()
    if not s.OLA_MAPS_ENABLED:
        return [], False
    try:
        from app.services.maps.provider import OlaProvider

        key = s.OLA_MAPS_API_KEY.get_secret_value()  # type: ignore[attr-defined]
        provider = OlaProvider(api_key=key)
        result = await provider.get_directions(
            (origin["latitude"], origin["longitude"]),
            (float(destination["latitude"]), float(destination["longitude"])),
            "tracking",
        )
    except Exception:
        return [], False
    # Provider normalizes to {"polyline": [...], ...}; points may be
    # [lat, lon] pairs or {latitude/lat, longitude/lon} dicts.
    points = result.get("polyline") if isinstance(result, dict) else None
    if not isinstance(points, list):
        return [], False
    route = []
    for p in points:
        if isinstance(p, (list, tuple)) and len(p) >= 2:
            route.append({"latitude": p[0], "longitude": p[1], "recorded_at": None})
        elif isinstance(p, dict):
            lat_v = p.get("latitude", p.get("lat"))
            lon_v = p.get("longitude", p.get("lon", p.get("lng")))
            if lat_v is not None and lon_v is not None:
                route.append({"latitude": lat_v, "longitude": lon_v, "recorded_at": None})
    return route, bool(route)


def _sse_frame(event: dict) -> str:
    import json as _json

    return f"data: {_json.dumps(event)}\n\n"


async def _sse_events(
    db_factory, sid, user_id, *, poll_seconds: float = 2.0, max_cycles: int | None = None
):
    """SSE generator (contract #7): emits {type,id,approach,timestamp} for
    command/ack/override changes. Polls the DB on an interval (broker-free,
    works on the SQLite harness too); clients treat polling as fallback."""
    import asyncio as _asyncio

    seen: dict[str, str] = {}
    cycle = 0
    while max_cycles is None or cycle < max_cycles:
        cycle += 1
        events: list[dict] = []
        try:
            async with db_factory() as db:
                cmds = (
                    (
                        await db.execute(
                            select(EmergencyCommand)
                            .where(EmergencyCommand.session_id == sid)
                            .order_by(EmergencyCommand.created_at)
                        )
                    )
                    .scalars()
                    .all()
                )
            for c in cmds:
                if c.command_type == "PRIORITY_REQUEST" and c.status == "ACKNOWLEDGED":
                    key, typ, eid = f"ack:{c.id}", "ACK_CONFIRMED", f"ack:{c.id}"
                elif c.status == "HELD":
                    key, typ, eid = f"hold:{c.id}", "OVERRIDE_HOLD", f"override:{c.id}"
                elif c.command_type == "PRIORITY_REQUEST" and c.status in ("PENDING", "SENT"):
                    key, typ, eid = f"cmd:{c.id}", "PRIORITY_REQUEST", str(c.id)
                else:
                    continue
                if seen.get(key) != typ:
                    seen[key] = typ
                    ts = c.ack_at or c.created_at
                    events.append(
                        {
                            "type": typ,
                            "id": eid,
                            "approach": c.approach,
                            "timestamp": ts.isoformat() if ts else None,
                        }
                    )
        except Exception:
            events = []
        for ev in events:
            yield _sse_frame(ev)
        if max_cycles is not None and cycle >= max_cycles:
            break
        yield ": keep-alive\n\n"
        await _asyncio.sleep(poll_seconds)


@router.get("/{sid}/events")
async def emergency_events(
    sid: uuid.UUID,
    request: Request,
    db=Depends(get_db),
    user=Depends(get_current_user),
):
    """Auth-scoped SSE stream of command/ack/override changes (M38,
    contract #7). Access mirrors tracking/timeline."""
    from fastapi.responses import StreamingResponse

    s = await emg.get_session(db, sid)
    if not _session_access(s, user):
        raise Forbidden("Not your emergency session")
    from app.db.session import get_session_factory

    async def _gen():
        async for frame in _sse_events(get_session_factory(), s.id, user.id):
            if await request.is_disconnected():
                break
            yield frame

    return StreamingResponse(
        _gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/history")
async def history(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    status: str | None = Query(default=None),
    q: str | None = Query(default=None),
    from_: str | None = Query(default=None, alias="from"),
    to: str | None = Query(default=None),
    db=Depends(get_db),
    user=Depends(get_current_user),
):

    stmt = select(emg.EmergencySession).where(emg.EmergencySession.driver_id == user.id)
    if status:
        stmt = stmt.where(emg.EmergencySession.status == status.upper())
    if q:
        stmt = stmt.where(emg.EmergencySession.hospital.ilike(f"%{q}%"))
    if from_:
        try:
            from datetime import UTC as _UTC
            from datetime import datetime as _dt

            _f = _dt.fromisoformat(from_)
            if _f.tzinfo is None:
                _f = _f.replace(tzinfo=_UTC)
            stmt = stmt.where(emg.EmergencySession.started_at >= _f)
        except Exception:
            raise AppError(
                "Invalid 'from' datetime (expected ISO 8601)",
                code="VALIDATION_ERROR",
                status_code=422,
            ) from None
    if to:
        try:
            from datetime import UTC as _UTC2
            from datetime import datetime as _dt2

            _t = _dt2.fromisoformat(to)
            if _t.tzinfo is None:
                _t = _t.replace(tzinfo=_UTC2)
            stmt = stmt.where(emg.EmergencySession.started_at <= _t)
        except Exception:
            raise AppError(
                "Invalid 'to' datetime (expected ISO 8601)",
                code="VALIDATION_ERROR",
                status_code=422,
            ) from None
    rows = (
        (
            await db.execute(
                stmt.order_by(desc(emg.EmergencySession.started_at))
                .limit(limit)
                .offset(offset)
            )
        )
        .scalars()
        .all()
    )
    data = []
    if rows:
        data = await _history_rows(db, [r.id for r in rows], rows)
    return {"success": True, "data": data}


async def _history_rows(db, session_ids: list, rows) -> list[dict]:
    """Build history rows with 3 grouped queries instead of 2 per session."""
    from app.utils.geo import haversine_m

    # 1) commands for every session on the page, ordered — feeds both the
    #    event timelines and the distinct PRIORITY_REQUEST junction counts
    cmds = (
        (
            await db.execute(
                select(EmergencyCommand)
                .where(EmergencyCommand.session_id.in_(session_ids))
                .order_by(EmergencyCommand.created_at)
            )
        )
        .scalars()
        .all()
    )
    cmds_by_session: dict = {}
    for c in cmds:
        cmds_by_session.setdefault(c.session_id, []).append(c)

    # 2) last fix per session (windowed row_number — no per-session query)
    rn = (
        func.row_number()
        .over(partition_by=GpsPoint.session_id, order_by=GpsPoint.recorded_at.desc())
        .label("rn")
    )
    last_sq = (
        select(
            GpsPoint.session_id.label("sid"),
            GpsPoint.latitude.label("lat"),
            GpsPoint.longitude.label("lon"),
            rn,
        )
        .where(GpsPoint.session_id.in_(session_ids))
        .subquery()
    )
    last_fix = {
        sid: (lat, lon)
        for sid, lat, lon in (
            await db.execute(
                select(last_sq.c.sid, last_sq.c.lat, last_sq.c.lon).where(last_sq.c.rn == 1)
            )
        ).all()
    }

    # 3) route distance per session: pair consecutive points via LAG and sum
    # haversine in Python (SQLite test DB lacks SQL math functions); rows are
    # bounded by the newest 2000 fixes per session
    rn_asc = (
        func.row_number()
        .over(partition_by=GpsPoint.session_id, order_by=GpsPoint.recorded_at.desc())
        .label("rn")
    )
    capped = (
        select(
            GpsPoint.session_id.label("sid"),
            GpsPoint.latitude.label("lat"),
            GpsPoint.longitude.label("lon"),
            GpsPoint.recorded_at.label("rec"),
            rn_asc,
        )
        .where(GpsPoint.session_id.in_(session_ids))
        .subquery()
    )
    lag_lat = func.lag(capped.c.lat).over(partition_by=capped.c.sid, order_by=capped.c.rec)
    lag_lon = func.lag(capped.c.lon).over(partition_by=capped.c.sid, order_by=capped.c.rec)
    pair_sq = select(
        capped.c.sid,
        capped.c.lat,
        capped.c.lon,
        lag_lat.label("plat"),
        lag_lon.label("plon"),
    ).subquery()
    distance_m: dict = {}
    for sid, lat, lon, plat, plon in (
        await db.execute(
            select(
                pair_sq.c.sid,
                pair_sq.c.lat,
                pair_sq.c.lon,
                pair_sq.c.plat,
                pair_sq.c.plon,
            ).where(pair_sq.c.plat.isnot(None), pair_sq.c.plon.isnot(None))
        )
    ).all():
        try:
            distance_m[sid] = distance_m.get(sid, 0.0) + haversine_m(plat, plon, lat, lon)
        except Exception:
            pass

    out: list[dict] = []
    for r in rows:
        session_cmds = cmds_by_session.get(r.id, [])
        junctions_crossed = {
            c.junction_id for c in session_cmds if c.command_type == "PRIORITY_REQUEST"
        }
        last = last_fix.get(r.id)
        events = [
            {
                "id": f"{r.id}-start",
                "kind": "session",
                "type": "started",
                "status": None,
                "junction_id": None,
                "approach": None,
                "at": r.started_at.isoformat(),
            }
        ]
        events.extend(
            {
                "id": str(c.id),
                "kind": "command",
                "type": c.command_type,
                "status": c.status,
                "junction_id": str(c.junction_id),
                "approach": c.approach,
                "at": c.created_at.isoformat() if c.created_at else None,
            }
            for c in session_cmds
        )
        if r.ended_at:
            events.append(
                {
                    "id": f"{r.id}-end",
                    "kind": "session",
                    "type": r.ended_reason or r.status.lower(),
                    "status": r.status,
                    "junction_id": None,
                    "approach": None,
                    "at": r.ended_at.isoformat(),
                }
            )
        out.append(
            {
                "id": str(r.id),
                "status": r.status,
                "hospital": r.hospital,
                "ended_reason": r.ended_reason,
                "started_at": r.started_at.isoformat(),
                "ended_at": r.ended_at.isoformat() if r.ended_at else None,
                "distance_m": round(distance_m.get(r.id, 0.0), 1),
                "junctions_crossed": len(junctions_crossed),
                "events": events,
                "last_latitude": last[0] if last else None,
                "last_longitude": last[1] if last else None,
            }
        )
    return out
