"""Ola Maps FastAPI router — /api/v1/maps."""

import json
import math
import time
import uuid
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse, Response

from app.core.config import get_settings
from app.core.dependencies import require_role
from app.core.exceptions import AppError, Unauthorized
from app.core.logging import get_logger
from app.core.security import create_map_assets_token, decode_token
from app.services.maps.assets import AssetRejected, content_type_for_path, validate_asset_path
from app.services.maps.limits import (
    acquire_asset_slot,
    check_directions_limit,
    check_style_limit,
    release_asset_slot,
)
from app.services.maps.provider import (
    MapsProviderError,
    OlaProvider,
    ProviderRejected,
    ProviderTimeout,
    ProviderUnavailable,
)
from app.services.maps.rewriter import filter_missing_source_layers, rewrite_style, rewrite_tilejson

logger = get_logger("maps")
router = APIRouter(prefix="/maps", tags=["maps"])


def get_ola_provider() -> OlaProvider:
    s = get_settings()
    key_holder = s.OLA_MAPS_API_KEY
    try:
        key = key_holder.get_secret_value()  # type: ignore[attr-defined]
    except Exception:
        key = str(key_holder)
    return OlaProvider(api_key=key)


def _request_id(request: Request) -> str:
    rid = getattr(request.state, "request_id", None)
    if rid and isinstance(rid, str) and rid:
        return rid
    return uuid.uuid4().hex[:12]


def _maps_enabled() -> tuple[bool, str]:
    s = get_settings()
    try:
        key = s.OLA_MAPS_API_KEY.get_secret_value()  # type: ignore[attr-defined]
    except Exception:
        key = str(s.OLA_MAPS_API_KEY)
    return bool(s.OLA_MAPS_ENABLED and key.strip()), key


def _validation_error(field: str, error_type: str) -> AppError:
    # Field + error type only — never coordinate values.
    return AppError(f"Invalid {field}: {error_type}", code="VALIDATION_ERROR", status_code=422)


def _validate_point(obj: dict, prefix: str) -> tuple[float, float]:
    if not isinstance(obj, dict):
        raise _validation_error(prefix, "invalid_type")
    if "latitude" not in obj or "longitude" not in obj:
        missing = "latitude" if "latitude" not in obj else "longitude"
        raise _validation_error(f"{prefix}.{missing}", "missing")
    lat = obj["latitude"]
    lng = obj["longitude"]
    for val, name in ((lat, f"{prefix}.latitude"), (lng, f"{prefix}.longitude")):
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            raise _validation_error(name, "invalid_type")
        f = float(val)
        if not math.isfinite(f):
            raise _validation_error(name, "not_finite")
    lat_f = float(lat)
    lng_f = float(lng)
    if not (-90 <= lat_f <= 90):
        raise _validation_error(f"{prefix}.latitude", "out_of_range")
    if not (-180 <= lng_f <= 180):
        raise _validation_error(f"{prefix}.longitude", "out_of_range")
    if lat_f == 0.0 and lng_f == 0.0:
        raise _validation_error(prefix, "unset_location")
    return lat_f, lng_f


def _validate_directions_body(payload: dict) -> tuple[tuple[float, float], tuple[float, float]]:
    if not isinstance(payload, dict):
        raise _validation_error("body", "invalid_type")
    if "origin" not in payload:
        raise _validation_error("origin", "missing")
    if "destination" not in payload:
        raise _validation_error("destination", "missing")
    origin = _validate_point(payload["origin"], "origin")
    destination = _validate_point(payload["destination"], "destination")
    return origin, destination


@router.post("/directions")
async def directions_endpoint(
    request: Request,
    user=Depends(require_role("DRIVER")),
    provider: OlaProvider = Depends(get_ola_provider),
):
    start = time.monotonic()
    req_id = _request_id(request)
    enabled, _key = _maps_enabled()
    if not enabled:
        logger.warning(
            "maps_api",
            operation="directions",
            outcome="disabled",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904

    # per-user rolling limit
    retry = check_directions_limit(str(user.id))
    if retry is not None:
        logger.warning(
            "maps_api",
            operation="directions",
            outcome="rate_limited",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        return JSONResponse(
            status_code=429,
            headers={"Retry-After": str(retry)},
            content={
                "success": False,
                "error": {"code": "RATE_LIMITED", "message": "Too many requests — retry later"},
                "request_id": req_id,
            },
        )

    # parse without FastAPI auto-validation (avoids echoing coordinate values to logs)
    try:
        payload = await request.json()
    except Exception:
        raise _validation_error("body", "invalid_json") from None

    try:
        origin, destination = _validate_directions_body(payload)
    except AppError:
        logger.warning(
            "maps_api",
            operation="directions",
            outcome="validation_error",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise

    try:
        result = await provider.get_directions(origin, destination, req_id)
    except ProviderTimeout:
        logger.warning(
            "maps_api",
            operation="directions",
            outcome="timeout",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904
    except ProviderRejected:
        logger.warning(
            "maps_api",
            operation="directions",
            outcome="rejected",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904
    except ProviderUnavailable as e:
        logger.warning(
            "maps_api",
            operation="directions",
            outcome="unavailable",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        headers = {}
        if getattr(e, "retry_after", None) is not None:
            headers["Retry-After"] = str(int(e.retry_after or 0))  # type: ignore[arg-type]
        return JSONResponse(
            status_code=503,
            headers=headers or None,
            content={
                "success": False,
                "error": {"code": "MAPS_UNAVAILABLE", "message": "Maps unavailable"},
                "request_id": req_id,
            },
        )
    except MapsProviderError:
        logger.warning(
            "maps_api",
            operation="directions",
            outcome="unavailable",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904

    elapsed = int((time.monotonic() - start) * 1000)
    logger.info(
        "maps_api",
        operation="directions",
        outcome="success",
        elapsed_ms=elapsed,
        request_id=req_id,
    )
    return {"success": True, "data": result}


async def _filter_missing_source_layers(style: dict, provider: OlaProvider, req_id: str) -> dict:
    """Drop style layers the sources' TileJSONs don't provide (see
    rewriter.filter_missing_source_layers). Fail-open per source: a TileJSON
    fetch failure keeps that source's layers unfiltered."""
    sources = style.get("sources") if isinstance(style, dict) else None
    if not isinstance(sources, dict):
        return style
    prefix = "/api/v1/maps/assets/"
    available: dict[str, set[str]] = {}
    for name, src in sources.items():
        url = src.get("url") if isinstance(src, dict) else None
        if not isinstance(url, str) or not url.startswith(prefix):
            continue
        try:
            host, vetted, kind = validate_asset_path(url[len(prefix):])
            if kind != "tilejson":
                continue
            content, _ct, _enc = await provider.get_asset(host, vetted, req_id)
            doc = json.loads(content.decode("utf-8", errors="strict"))
            ids: set[str] = set()
            for layer in doc.get("vector_layers", []):
                if isinstance(layer, dict) and isinstance(layer.get("id"), str):
                    ids.add(layer["id"])
            if ids:
                available[name] = ids
        except Exception:
            logger.warning(
                "maps_api",
                operation="style_filter",
                outcome="tilejson_fetch_failed",
                source=name,
                request_id=req_id,
            )
    if not available:
        return style
    filtered = filter_missing_source_layers(style, available)
    dropped = len(style.get("layers") or []) - len(filtered.get("layers") or [])
    if dropped:
        logger.info(
            "maps_api",
            operation="style_filter",
            outcome="dropped_missing_source_layers",
            dropped=dropped,
            request_id=req_id,
        )
    return filtered


@router.get("/style")
async def style_endpoint(
    request: Request,
    user=Depends(require_role("ADMIN", "HOSPITAL", "POLICE", "DRIVER")),
    provider: OlaProvider = Depends(get_ola_provider),
):
    start = time.monotonic()
    req_id = _request_id(request)
    enabled, _key = _maps_enabled()
    if not enabled:
        logger.warning(
            "maps_api",
            operation="style",
            outcome="disabled",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904

    retry = check_style_limit(str(user.id))
    if retry is not None:
        logger.warning(
            "maps_api",
            operation="style",
            outcome="rate_limited",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        return JSONResponse(
            status_code=429,
            headers={"Retry-After": str(retry)},
            content={
                "success": False,
                "error": {"code": "RATE_LIMITED", "message": "Too many requests — retry later"},
                "request_id": req_id,
            },
        )

    try:
        style = await provider.get_style(req_id)
    except ProviderTimeout:
        logger.warning(
            "maps_api",
            operation="style",
            outcome="timeout",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904
    except ProviderRejected:
        logger.warning(
            "maps_api",
            operation="style",
            outcome="rejected",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904
    except ProviderUnavailable as e:
        logger.warning(
            "maps_api",
            operation="style",
            outcome="unavailable",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        headers = {}
        if getattr(e, "retry_after", None) is not None:
            headers["Retry-After"] = str(int(e.retry_after or 0))  # type: ignore[arg-type]
        return JSONResponse(
            status_code=503,
            headers=headers or None,
            content={
                "success": False,
                "error": {"code": "MAPS_UNAVAILABLE", "message": "Maps unavailable"},
                "request_id": req_id,
            },
        )
    except MapsProviderError:
        logger.warning(
            "maps_api",
            operation="style",
            outcome="unavailable",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904

    rewritten = rewrite_style(style, base_url=str(request.base_url))
    rewritten = await _filter_missing_source_layers(rewritten, provider, req_id)
    token = create_map_assets_token(str(user.id))
    expires_at = (datetime.now(UTC) + timedelta(minutes=5)).isoformat()
    elapsed = int((time.monotonic() - start) * 1000)
    logger.info(
        "maps_api",
        operation="style",
        outcome="success",
        elapsed_ms=elapsed,
        request_id=req_id,
    )
    return JSONResponse(
        status_code=200,
        headers={"Cache-Control": "no-store"},
        content={
            "success": True,
            "data": {"style": rewritten, "asset_token": token, "expires_at": expires_at},
            "request_id": req_id,
        },
    )


@router.get("/assets/{resource_path:path}")
async def assets_endpoint(
    request: Request,
    resource_path: str,
    provider: OlaProvider = Depends(get_ola_provider),
):
    start = time.monotonic()
    req_id = _request_id(request)
    # map-assets token required; wrong type / invalid -> 401
    auth = request.headers.get("Authorization", "")
    if not auth or not auth.lower().startswith("bearer "):
        logger.warning(
            "maps_api",
            operation="assets",
            outcome="unauthorized",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise Unauthorized("Missing bearer token")
    raw = auth[7:].strip()
    if not raw:
        logger.warning(
            "maps_api",
            operation="assets",
            outcome="unauthorized",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise Unauthorized("Missing bearer token")
    try:
        payload = decode_token(raw)
    except Unauthorized:
        logger.warning(
            "maps_api",
            operation="assets",
            outcome="unauthorized",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise
    if payload.get("type") != "map-assets":
        logger.warning(
            "maps_api",
            operation="assets",
            outcome="unauthorized",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise Unauthorized("Invalid token scope")

    enabled, _key = _maps_enabled()
    if not enabled:
        logger.warning(
            "maps_api",
            operation="assets",
            outcome="disabled",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904

    try:
        host, vetted_path, kind = validate_asset_path(resource_path)
    except AssetRejected:
        logger.warning(
            "maps_api",
            operation="assets",
            outcome="rejected",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        # rejected path: 404 is the least informative and does not echo input
        return JSONResponse(
            status_code=404,
            content={
                "success": False,
                "error": {"code": "NOT_FOUND", "message": "Asset not found"},
                "request_id": req_id,
            },
        )

    # in-flight cap (separate budget from directions/style)
    if not await acquire_asset_slot(timeout=0.0):
        logger.warning(
            "maps_api",
            operation="assets",
            outcome="rate_limited",
            elapsed_ms=int((time.monotonic() - start) * 1000),
            request_id=req_id,
        )
        return JSONResponse(
            status_code=503,
            headers={"Retry-After": "1"},
            content={
                "success": False,
                "error": {"code": "MAPS_UNAVAILABLE", "message": "Maps unavailable"},
                "request_id": req_id,
            },
        )

    try:
        try:
            content, media_type, encoding = await provider.get_asset(host, vetted_path, req_id)
        except ProviderTimeout:
            logger.warning(
                "maps_api",
                operation="assets",
                outcome="timeout",
                elapsed_ms=int((time.monotonic() - start) * 1000),
                request_id=req_id,
            )
            raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904
        except ProviderRejected:
            logger.warning(
                "maps_api",
                operation="assets",
                outcome="rejected",
                elapsed_ms=int((time.monotonic() - start) * 1000),
                request_id=req_id,
            )
            raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904
        except ProviderUnavailable as e:
            logger.warning(
                "maps_api",
                operation="assets",
                outcome="unavailable",
                elapsed_ms=int((time.monotonic() - start) * 1000),
                request_id=req_id,
            )
            headers = {}
            if getattr(e, "retry_after", None) is not None:
                headers["Retry-After"] = str(int(e.retry_after or 0))  # type: ignore[arg-type]
            return JSONResponse(
                status_code=503,
                headers=headers or None,
                content={
                    "success": False,
                    "error": {"code": "MAPS_UNAVAILABLE", "message": "Maps unavailable"},
                    "request_id": req_id,
                },
            )
        except MapsProviderError:
            logger.warning(
                "maps_api",
                operation="assets",
                outcome="unavailable",
                elapsed_ms=int((time.monotonic() - start) * 1000),
                request_id=req_id,
            )
            raise AppError("Maps unavailable", code="MAPS_UNAVAILABLE", status_code=503)  # noqa: B904
    finally:
        release_asset_slot()

    # nested TileJSON: rewrite tiles templates before returning
    if kind == "tilejson" and vetted_path.lower().endswith(".json"):
        try:
            obj = json.loads(content.decode("utf-8", errors="strict"))
            if isinstance(obj, dict) and "tiles" in obj:
                rewritten = rewrite_tilejson(obj)
                content = json.dumps(rewritten, separators=(",", ":")).encode("utf-8")
                media_type = "application/json"
                encoding = None
        except Exception:
            pass
    else:
        # prefer extension-derived type when upstream omits it
        if not media_type or media_type == "application/octet-stream":
            media_type = content_type_for_path(vetted_path, fallback=media_type)

    elapsed = int((time.monotonic() - start) * 1000)
    logger.info(
        "maps_api",
        operation="assets",
        outcome="success",
        elapsed_ms=elapsed,
        request_id=req_id,
    )
    headers = {}
    if encoding:
        headers["Content-Encoding"] = encoding
    return Response(content=content, media_type=media_type, headers=headers or None)
