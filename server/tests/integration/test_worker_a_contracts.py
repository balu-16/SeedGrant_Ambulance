"""Worker-A contract tests: M7 revocation, M14/M15/M16, M20, M21, M26,
M33, M38 SSE, contract #1 ACK synthetic events, M8 seed gate."""

import json
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select

from .conftest import (
    PASSWORD,
    device_headers,
    gps_near_junction,
    insert_priority_command,
)

pytestmark = pytest.mark.asyncio


# ---- M7: ver-bound access tokens -------------------------------------------


async def test_logout_kills_no_sid_access_token(client, driver):
    h = driver["headers"]
    me = await client.get("/api/v1/auth/me", headers=h)
    assert me.status_code == 200
    out = await client.post("/api/v1/auth/logout", headers=h)
    assert out.status_code == 200
    # the same (no-sid) access token is dead immediately, not at TTL expiry
    me2 = await client.get("/api/v1/auth/me", headers=h)
    assert me2.status_code == 401


async def test_password_change_kills_access_and_reports_all_revoked(client, driver):
    h = driver["headers"]
    r = await client.post(
        "/api/v1/auth/change-password",
        json={"current_password": PASSWORD, "new_password": "NewPassw0rd!"},
        headers=h,
    )
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["all_sessions_revoked"] is True  # truthful UX contract (M7)
    me = await client.get("/api/v1/auth/me", headers=h)
    assert me.status_code == 401


# ---- M16: poll returns until acked ------------------------------------------


async def test_pending_poll_idempotent_until_acked(
    client, admin, db_factory, junction, device
):
    cmd = await insert_priority_command(db_factory, uuid.UUID(junction["id"]))
    hdrs = device_headers(device)
    params = {"junction_id": junction["id"]}
    r1 = await client.get("/api/v1/commands/pending", headers=hdrs, params=params)
    assert r1.status_code == 200, r1.text
    ids1 = [p["id"] for p in r1.json()["data"]]
    assert str(cmd.id) in ids1
    # second poll BEFORE ack: still listed (old SENT-flip made it invisible)
    r2 = await client.get("/api/v1/commands/pending", headers=hdrs, params=params)
    ids2 = [p["id"] for p in r2.json()["data"]]
    assert str(cmd.id) in ids2
    attempt = next(p["attempt"] for p in r2.json()["data"] if p["id"] == str(cmd.id))
    ack = await client.post(
        f"/api/v1/commands/{cmd.id}/ack", headers=hdrs, json={"attempt": attempt}
    )
    assert ack.status_code == 200, ack.text
    r3 = await client.get("/api/v1/commands/pending", headers=hdrs, params=params)
    assert str(cmd.id) not in [p["id"] for p in r3.json()["data"]]


# ---- M15: junction_seq allocation --------------------------------------------


async def test_junction_seq_monotonic_per_junction(db_factory, junction):
    from app.models.emergency import EmergencyCommand, EmergencySession
    from app.models.user import Ambulance
    from app.services.command_service import allocate_junction_seq, correlation_id

    jid = uuid.UUID(junction["id"])
    seqs = []
    for _ in range(3):
        async with db_factory() as s:
            seqs.append(await allocate_junction_seq(s, jid))
            amb = Ambulance(vehicle_no=f"SEQ-{uuid.uuid4().hex[:8].upper()}")
            s.add(amb)
            await s.flush()
            sess = EmergencySession(ambulance_id=amb.id, driver_id=uuid.uuid4(), status="ACTIVE")
            s.add(sess)
            await s.flush()
            s.add(
                EmergencyCommand(
                    session_id=sess.id,
                    junction_id=jid,
                    approach="NORTH",
                    command_type="PRIORITY_REQUEST",
                    status="PENDING",
                    correlation_id=correlation_id(sess.id, jid, "NORTH", "PRIORITY_REQUEST"),
                    expires_at=datetime.now(UTC) + timedelta(seconds=60),
                    junction_seq=seqs[-1],
                )
            )
            await s.commit()
    assert seqs == [1, 2, 3]


# ---- contract #1 + M26 + M14 via a live GPS flow ------------------------------


async def _drive_to_priority(client, driver, emergency_session, junction, db_factory):
    """One GPS fix near the junction -> PRIORITY_REQUEST created."""
    fix = await gps_near_junction(db_factory, uuid.UUID(junction["id"]))
    sid = emergency_session["session_id"]
    r = await client.post(
        f"/api/v1/emergencies/{sid}/gps", headers=driver["headers"], json=fix
    )
    assert r.status_code == 200, r.text
    return sid, r.json()["data"]


async def test_gps_current_surfaces_ack_confirmed(
    client, driver, emergency_session, junction, device, db_factory
):
    sid, data = await _drive_to_priority(
        client, driver, emergency_session, junction, db_factory
    )
    cmd = data.get("command")
    assert cmd and cmd["type"] == "PRIORITY_REQUEST", data
    # device acks
    ack = await client.post(
        f"/api/v1/commands/{cmd['id']}/ack",
        headers=device_headers(device),
        json={"attempt": 1},
    )
    assert ack.status_code == 200, ack.text
    # emergency status now surfaces the synthetic ack event (contract #1)
    cur = await client.get("/api/v1/emergencies/current", headers=driver["headers"])
    assert cur.status_code == 200, cur.text
    assert cur.json()["data"]["command"] == {
        "id": f"ack:{cmd['id']}",
        "type": "ACK_CONFIRMED",
        "approach": cmd["approach"],
    }


async def test_tracking_trail_and_destination(
    client, admin, driver, emergency_session, junction, db_factory
):
    sid, _ = await _drive_to_priority(client, driver, emergency_session, junction, db_factory)
    r = await client.get(f"/api/v1/emergencies/{sid}/tracking", headers=admin["headers"])
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert len(data["trail"]) >= 1
    assert {"latitude", "longitude", "recorded_at"} <= set(data["trail"][0])
    assert "destination" in data and "route" in data
    assert data["route_available"] is False  # maps unconfigured -> honest empty


async def test_timeline_pagination_and_counts(
    client, admin, driver, emergency_session, db_factory
):
    sid = emergency_session["session_id"]
    r = await client.get(
        f"/api/v1/emergencies/{sid}/timeline?limit=1&offset=0", headers=admin["headers"]
    )
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["total"] >= 1 and len(data["items"]) == 1 and data["limit"] == 1
    if data["total"] > 1:
        r2 = await client.get(
            f"/api/v1/emergencies/{sid}/timeline?limit=1&offset=1", headers=admin["headers"]
        )
        assert r2.json()["data"]["items"][0]["id"] != data["items"][0]["id"]
    c = await client.get("/api/v1/admin/counts", headers=admin["headers"])
    assert c.status_code == 200, c.text
    cdata = c.json()["data"]
    assert cdata["active_emergencies"] >= 1
    assert isinstance(cdata["pending_commands"], int) and cdata["pending_commands"] >= 0
    assert isinstance(cdata["active_by_status"], dict)


# ---- M38: SSE generator ---------------------------------------------------------


async def test_sse_events_emit_ack(db_factory, junction):
    from app.api.v1.emergencies import _sse_events
    from app.models.emergency import EmergencyCommand

    cmd = await insert_priority_command(db_factory, uuid.UUID(junction["id"]))
    async with db_factory() as s:
        row = (
            await s.execute(select(EmergencyCommand).where(EmergencyCommand.id == cmd.id))
        ).scalar_one()
        row.status = "ACKNOWLEDGED"
        row.ack_at = datetime.now(UTC)
        await s.commit()
    frames = [
        f
        async for f in _sse_events(
            db_factory, cmd.session_id, uuid.uuid4(), poll_seconds=0, max_cycles=1
        )
    ]
    payloads = [
        json.loads(f[len("data: ") :]) for f in frames if f.startswith("data: ")
    ]
    assert payloads and payloads[0]["type"] == "ACK_CONFIRMED"
    assert payloads[0]["id"] == f"ack:{cmd.id}"
    assert set(payloads[0]) >= {"type", "id", "approach", "timestamp"}


# ---- M21: override gated off outside demo mode ----------------------------------


async def test_override_forbidden_outside_demo_mode(
    client, admin, junction, db_factory, monkeypatch
):
    # Hermetic: demo-mode fixtures in other files must not leak DEMO_MODE
    # (env or cached Settings) into this gated-off assertion.
    monkeypatch.delenv("DEMO_MODE", raising=False)
    from app.core.config import get_settings

    get_settings.cache_clear()
    # hermetic env has DEMO_MODE unset -> manual controls disabled (M21)
    cmd = await insert_priority_command(db_factory, uuid.UUID(junction["id"]))
    r = await client.post(
        f"/api/v1/junctions/{junction['id']}/override",
        headers=admin["headers"],
        json={"action": "FORCE_RELEASE", "reason": "should be gated"},
    )
    assert r.status_code == 403, r.text
    assert r.json()["error"]["code"] == "MANUAL_CONTROLS_DISABLED"
    assert cmd is not None


# ---- M20: MQTT topic/device binding ----------------------------------------------


async def test_mqtt_binding_mismatch_rejected(db_factory, junction, device, monkeypatch):
    import app.db.session as session_mod
    from app.main import _ingest_mqtt_message
    from app.models.device import Telemetry

    jid = junction["id"]
    monkeypatch.setattr(session_mod, "get_session_factory", lambda: db_factory)
    # payload asserts a DIFFERENT junction than the topic -> rejected
    await _ingest_mqtt_message(
        f"junction/{jid}/telemetry",
        {"junction_id": str(uuid.uuid4()), "state": "spoofed"},
    )
    async with db_factory() as s:
        rows = (await s.execute(select(Telemetry))).scalars().all()
        assert rows == []
    # matching binding + valid signature ingest works; sig stripped at rest
    from app.core.dependencies import hash_api_key
    from app.main import _mqtt_signature

    topic = f"junction/{jid}/telemetry"
    body = {"junction_id": jid, "state": "ok"}
    body["_sig"] = _mqtt_signature(
        hash_api_key(device["api_key"]), topic, "telemetry", body
    )
    await _ingest_mqtt_message(topic, body)
    async with db_factory() as s:
        rows = (await s.execute(select(Telemetry))).scalars().all()
        assert len(rows) == 1
        assert "_sig" not in rows[0].payload


async def test_mqtt_unsigned_and_wrong_signature_rejected(
    db_factory, junction, device, monkeypatch
):
    import app.db.session as session_mod
    from app.main import _ingest_mqtt_message
    from app.models.device import Telemetry

    jid = junction["id"]
    monkeypatch.setattr(session_mod, "get_session_factory", lambda: db_factory)
    topic = f"junction/{jid}/telemetry"
    # unsigned, identity omitted entirely -> rejected (omission bypass closed)
    await _ingest_mqtt_message(topic, {"state": "no-identity"})
    # asserts the victim device's identity but carries no valid signature
    await _ingest_mqtt_message(
        topic,
        {"device_id": device["device_id"], "junction_id": jid, "state": "spoof"},
    )
    # signed with the wrong key -> rejected
    await _ingest_mqtt_message(
        topic,
        {"junction_id": jid, "state": "wrong-key", "_sig": "0" * 64},
    )
    async with db_factory() as s:
        rows = (await s.execute(select(Telemetry))).scalars().all()
        assert rows == []


# ---- M8: seed gate ------------------------------------------------------------------


async def test_seed_gate_requires_opt_in(monkeypatch):
    from app.db.seed import seed_passwords

    for k in (
        "SEED_ALLOW_KNOWN_PASSWORDS",
        "DEMO_MODE",
        "SEED_ADMIN_PASSWORD",
        "SEED_DRIVER_PASSWORD",
        "SEED_HOSPITAL_PASSWORD",
        "SEED_POLICE_PASSWORD",
    ):
        monkeypatch.delenv(k, raising=False)
    with pytest.raises(ValueError, match="Refusing to seed"):
        seed_passwords()
    monkeypatch.setenv("SEED_ALLOW_KNOWN_PASSWORDS", "1")
    pws = seed_passwords()
    assert set(pws) == {"admin", "driver", "hospital", "police"}


# ---- M33: prod docs + trusted host + security headers -------------------------------


async def test_prod_disables_docs_and_rejects_bad_host(monkeypatch):
    import httpx

    monkeypatch.setenv("ENVIRONMENT", "prod")
    from app.core.config import get_settings

    get_settings.cache_clear()
    try:
        from app.main import create_app

        prod_app = create_app()
        transport = httpx.ASGITransport(app=prod_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as ac:
            docs = await ac.get("/docs")
            assert docs.status_code == 404
            bad = await ac.get("/health", headers={"Host": "evil.example.com"})
            assert bad.status_code == 400
            ok = await ac.get("/health")
            assert ok.status_code == 200
            assert ok.headers.get("x-content-type-options") == "nosniff"
            assert "frame-ancestors" in ok.headers.get("content-security-policy", "")
    finally:
        get_settings.cache_clear()


# ---- M37: approaches editable ---------------------------------------------------


async def test_approach_patch_editable(client, admin, driver):
    r = await client.post(
        "/api/v1/junctions",
        json={
            "name": "Approach Test Jct",
            "latitude": 17.4,
            "longitude": 78.4,
            "radius_m": 300,
        },
        headers=admin["headers"],
    )
    assert r.status_code == 200, r.text
    jid = r.json()["data"]["id"]

    p = await client.patch(
        f"/api/v1/junctions/{jid}/approaches/north",
        json={"heading_min": 310, "entry_lat": 17.41},
        headers=admin["headers"],
    )
    assert p.status_code == 200, p.text
    data = p.json()["data"]
    assert data["direction"] == "NORTH"
    assert data["heading_min"] == 310
    assert data["entry_lat"] == 17.41

    g = await client.get(f"/api/v1/junctions/{jid}", headers=admin["headers"])
    assert g.status_code == 200, g.text
    north = [
        a for a in g.json()["data"]["approaches"] if a["direction"] == "NORTH"
    ][0]
    assert north["heading_min"] == 310

    bad = await client.patch(
        f"/api/v1/junctions/{jid}/approaches/northwest",
        json={"heading_min": 1},
        headers=admin["headers"],
    )
    assert bad.status_code == 404

    oor = await client.patch(
        f"/api/v1/junctions/{jid}/approaches/NORTH",
        json={"heading_min": 400},
        headers=admin["headers"],
    )
    assert oor.status_code == 422

    forb = await client.patch(
        f"/api/v1/junctions/{jid}/approaches/NORTH",
        json={"heading_min": 1},
        headers=driver["headers"],
    )
    assert forb.status_code == 403
