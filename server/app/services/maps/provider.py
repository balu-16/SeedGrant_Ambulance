"""Ola Maps provider adapter (httpx, injectable transport).

All provider HTTP goes through one place so:
  * the api_key + request-id are attached server-side only,
  * deadlines bound the *total* operation (including the one retry),
  * redirects are never followed,
  * logs never contain URL / key / body / coordinates.

Callers map the low-level exceptions to the public FastAPI contract:

  ProviderTimeout      -> 503 MAPS_UNAVAILABLE (timeout)
  ProviderRejected     -> 503 MAPS_UNAVAILABLE (rejection / bad upstream auth / bad shape)
  ProviderUnavailable  -> 503 MAPS_UNAVAILABLE (upstream 5xx, quota, transport)
"""

import asyncio
import json
import logging
import math
import time
from datetime import datetime
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

from app.core.logging import get_logger
from app.services.maps.polyline import decode_polyline

logger = get_logger("maps")

# Suppress httpx request-URL logging: query strings carry api_key + coordinates.
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

OLA_ORIGIN = "https://api.olamaps.io"
DIRECTIONS_PATH = "/routing/v1/directions"
STYLE_PATH = "/tiles/vector/v1/styles/default-light-standard/style.json"

DIRECTIONS_DEADLINE_S = 3.0
STYLE_DEADLINE_S = 5.0
ASSET_DEADLINE_S = 5.0
MAX_BODY_BYTES = 1_048_576
ASSET_MAX_BYTES = 10 * 1024 * 1024


class MapsProviderError(Exception):
    code = "MAPS_UNAVAILABLE"
    retry_after: float | None = None

    def __init__(
        self,
        message: str = "Maps unavailable",
        *,
        code: str = "",
        retry_after: float | None = None,
    ):
        super().__init__(message)
        self.message = message
        if code:
            self.code = code
        self.retry_after = retry_after


class ProviderTimeout(MapsProviderError):
    code = "MAPS_UNAVAILABLE"


class ProviderRejected(MapsProviderError):
    code = "MAPS_UNAVAILABLE"


class ProviderUnavailable(MapsProviderError):
    code = "MAPS_UNAVAILABLE"


def _parse_retry_after(value: str | None) -> float | None:
    if not value:
        return None
    v = value.strip()
    if not v:
        return None
    if v.lstrip("+-").isdigit():
        try:
            secs = int(v)
            return float(secs) if secs >= 0 else None
        except ValueError:
            return None
    try:
        dt = parsedate_to_datetime(v)
        if dt is None:
            return None
        # ensure aware
        if dt.tzinfo is None:
            from datetime import UTC

            dt = dt.replace(tzinfo=UTC)
        delta = (dt - datetime.now(dt.tzinfo)).total_seconds()
        return float(max(0.0, delta))
    except Exception:
        return None


def _numeric_value(raw: Any) -> float:
    if isinstance(raw, bool):
        raise ValueError("bool not numeric")
    if isinstance(raw, (int, float)):
        v = float(raw)
        if not math.isfinite(v):
            raise ValueError("non-finite")
        return v
    if isinstance(raw, dict):
        for k in ("value", "meters", "seconds"):
            if k in raw:
                return _numeric_value(raw[k])
        raise ValueError("dict without numeric value")
    raise ValueError("not numeric")


class OlaProvider:
    """One adapter for every Ola call. Pass ``transport`` in tests."""

    def __init__(
        self,
        api_key: str,
        transport: httpx.AsyncBaseTransport | httpx.BaseTransport | None = None,
    ) -> None:
        self._api_key = api_key
        self._transport = transport

    # ------------------------------------------------------------------
    # helpers
    # ------------------------------------------------------------------
    def _client(self, timeout: float) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            transport=self._transport,  # type: ignore[arg-type]
            timeout=timeout,
            follow_redirects=False,
        )

    def _headers(self, request_id: str) -> dict[str, str]:
        return {"X-Request-Id": request_id}

    async def _request_with_deadline(
        self,
        *,
        operation: str,
        method: str,
        url: str,
        params: dict[str, str],
        request_id: str,
        deadline_s: float,
        max_attempts: int = 2,
    ) -> httpx.Response:
        """Single retry (on transport failure / 5xx) inside one deadline.

        429 / 401 / 403 / 4xx fail fast — no retry. Redirects (3xx with
        follow_redirects=False) are surfaced as ProviderRejected.
        Raises MapsProviderError subclasses on any failure.
        """
        start = time.monotonic()
        deadline = start + deadline_s
        last_err: MapsProviderError = ProviderUnavailable("Maps unavailable")
        attempt = 0
        while attempt < max(1, max_attempts):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                last_err = ProviderTimeout("Maps unavailable")
                logger.warning(
                    "maps_provider",
                    operation=operation,
                    outcome="timeout",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
                break
            try:
                async with self._client(remaining) as client:
                    resp = await client.request(
                        method,
                        url,
                        params=params,
                        headers=self._headers(request_id),
                    )
            except (
                httpx.TimeoutException,
                httpx.ConnectTimeout,
                httpx.ReadTimeout,
                httpx.WriteTimeout,
                httpx.PoolTimeout,
            ):
                last_err = ProviderTimeout("Maps unavailable")
                logger.warning(
                    "maps_provider",
                    operation=operation,
                    outcome="timeout",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
            except (httpx.TransportError, httpx.NetworkError, httpx.ConnectError):
                last_err = ProviderUnavailable("Maps unavailable")
                logger.warning(
                    "maps_provider",
                    operation=operation,
                    outcome="unavailable",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
            except TimeoutError:
                last_err = ProviderTimeout("Maps unavailable")
                logger.warning(
                    "maps_provider",
                    operation=operation,
                    outcome="timeout",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
            else:
                status = resp.status_code
                if status == 200:
                    # bound body before JSON parsing (decode later via .content)
                    if len(resp.content) > MAX_BODY_BYTES:
                        logger.warning(
                            "maps_provider",
                            operation=operation,
                            outcome="invalid_response",
                            elapsed_ms=int((time.monotonic() - start) * 1000),
                            request_id=request_id,
                        )
                        raise ProviderRejected("Maps unavailable")  # noqa: B904
                    if time.monotonic() > deadline:
                        last_err = ProviderTimeout("Maps unavailable")
                        logger.warning(
                            "maps_provider",
                            operation=operation,
                            outcome="timeout",
                            elapsed_ms=int((time.monotonic() - start) * 1000),
                            request_id=request_id,
                        )
                        break
                    return resp
                if status in (401, 403):
                    logger.warning(
                        "maps_provider",
                        operation=operation,
                        outcome="credential_rejected",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    raise ProviderRejected("Maps unavailable")  # noqa: B904
                if status == 429:
                    retry_after = _parse_retry_after(resp.headers.get("retry-after"))
                    logger.warning(
                        "maps_provider",
                        operation=operation,
                        outcome="quota",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    raise ProviderUnavailable("Maps unavailable", retry_after=retry_after)
                if 300 <= status < 400:
                    logger.warning(
                        "maps_provider",
                        operation=operation,
                        outcome="rejected",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    raise ProviderRejected("Maps unavailable")  # noqa: B904
                if 400 <= status < 500:
                    logger.warning(
                        "maps_provider",
                        operation=operation,
                        outcome="rejected",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    raise ProviderRejected("Maps unavailable")  # noqa: B904
                # 5xx -> retryable
                logger.warning(
                    "maps_provider",
                    operation=operation,
                    outcome="unavailable",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
                last_err = ProviderUnavailable("Maps unavailable")
            attempt += 1
            if attempt >= max(1, max_attempts):
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                last_err = ProviderTimeout("Maps unavailable")
                break
            # tiny backoff, still bounded by deadline
            backoff = min(0.05 * attempt, max(0.0, remaining - 0.01))
            if backoff > 0:
                await asyncio.sleep(backoff)
        raise last_err

    # ------------------------------------------------------------------
    # directions
    # ------------------------------------------------------------------
    async def get_directions(
        self,
        origin: tuple[float, float],
        destination: tuple[float, float],
        request_id: str,
    ) -> dict[str, Any]:
        """Fetch + normalize the primary Ola route.

        Returns ``{"polyline": [...], "distance_m": int, "duration_s": int}``.

        Documented no-route (HTTP 200 ``{"success": True, "data": None}``)
        normalizes to ``{"polyline": [], "distance_m": 0, "duration_s": 0}``.
        """
        origin_s = f"{origin[0]},{origin[1]}"
        destination_s = f"{destination[0]},{destination[1]}"
        params = {
            "origin": origin_s,
            "destination": destination_s,
            "mode": "driving",
            "overview": "full",
            "steps": "false",
            "alternatives": "false",
            "api_key": self._api_key,
        }
        url = OLA_ORIGIN + DIRECTIONS_PATH
        start = time.monotonic()
        resp = await self._request_with_deadline(
            operation="directions",
            method="POST",
            url=url,
            params=params,
            request_id=request_id,
            deadline_s=DIRECTIONS_DEADLINE_S,
            max_attempts=2,
        )
        elapsed_ms = int((time.monotonic() - start) * 1000)
        # parse JSON without logging body
        try:
            payload = json.loads(resp.content.decode("utf-8", errors="strict"))
        except Exception:
            logger.warning(
                "maps_provider",
                operation="directions",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904

        # documented no-route envelope
        if isinstance(payload, dict):
            if payload.get("success") is True and payload.get("data") is None:
                logger.info(
                    "maps_provider",
                    operation="directions",
                    outcome="no_route",
                    elapsed_ms=elapsed_ms,
                    request_id=request_id,
                )
                return {"polyline": [], "distance_m": 0, "duration_s": 0}

        routes: list[Any] | None = None
        status_val: Any = None
        # tolerate either flat or wrapped routes
        if isinstance(payload, dict):
            if isinstance(payload.get("data"), dict) and isinstance(payload["data"].get("routes"), list):  # noqa: E501
                routes = payload["data"]["routes"]
                status_val = payload["data"].get("status") or payload.get("status")
            elif isinstance(payload.get("routes"), list):
                routes = payload["routes"]
                status_val = payload.get("status")
            elif "data" in payload and payload["data"] is None:
                return {"polyline": [], "distance_m": 0, "duration_s": 0}
        if routes is None or len(routes) == 0:
            logger.warning(
                "maps_provider",
                operation="directions",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904

        # status check when present: allow OK / SUCCESS only
        if status_val is not None:
            s = str(status_val).strip().upper()
            if s not in ("OK", "SUCCESS"):
                logger.warning(
                    "maps_provider",
                    operation="directions",
                    outcome="invalid_response",
                    elapsed_ms=elapsed_ms,
                    request_id=request_id,
                )
                raise ProviderRejected("Maps unavailable")  # noqa: B904

        route = routes[0]
        if not isinstance(route, dict):
            logger.warning(
                "maps_provider",
                operation="directions",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904

        # legs summation
        legs = route.get("legs")
        if not isinstance(legs, list) or len(legs) == 0:
            logger.warning(
                "maps_provider",
                operation="directions",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904
        distance_m = 0.0
        duration_s = 0.0
        try:
            for leg in legs:
                if not isinstance(leg, dict):
                    raise ValueError("leg not dict")
                distance_m += _numeric_value(leg.get("distance"))
                duration_s += _numeric_value(leg.get("duration"))
        except Exception:
            logger.warning(
                "maps_provider",
                operation="directions",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904
        if not math.isfinite(distance_m) or not math.isfinite(duration_s):
            logger.warning(
                "maps_provider",
                operation="directions",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904
        if distance_m < 0 or duration_s < 0:
            logger.warning(
                "maps_provider",
                operation="directions",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904

        # overview_polyline decode
        polyline: list[dict[str, float]] = []
        try:
            op = route.get("overview_polyline", route.get("overviewPolyline"))
            if op is None:
                raise ValueError("missing overview_polyline")
            enc = ""
            prec = 5
            if isinstance(op, str):
                enc = op
                prec = 5
            elif isinstance(op, dict):
                enc = op.get("points") or op.get("polyline") or op.get("encoded") or ""
                prec = int(op.get("precision", 5))
            else:
                raise ValueError("bad overview_polyline type")
            if not isinstance(enc, str) or enc == "":
                raise ValueError("empty overview_polyline")
            if prec not in (5, 6):
                raise ValueError("bad precision")
            pts = decode_polyline(enc, precision=prec)
            if not pts:
                raise ValueError("empty decoded polyline")
            for la, lo in pts:
                if not math.isfinite(la) or not math.isfinite(lo):
                    raise ValueError("non-finite decoded")
                if not (-90 <= la <= 90 and -180 <= lo <= 180):
                    raise ValueError("decoded out of range")
                polyline.append({"latitude": float(la), "longitude": float(lo)})
        except Exception:
            logger.warning(
                "maps_provider",
                operation="directions",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904

        logger.info(
            "maps_provider",
            operation="directions",
            outcome="success",
            elapsed_ms=elapsed_ms,
            request_id=request_id,
        )
        return {
            "polyline": polyline,
            "distance_m": int(round(distance_m)),
            "duration_s": int(round(duration_s)),
        }

    # ------------------------------------------------------------------
    # style
    # ------------------------------------------------------------------
    async def get_style(self, request_id: str) -> dict[str, Any]:
        """Fetch the published default-light-standard style JSON."""
        start = time.monotonic()
        url = OLA_ORIGIN + STYLE_PATH
        params = {"api_key": self._api_key}
        resp = await self._request_with_deadline(
            operation="style",
            method="GET",
            url=url,
            params=params,
            request_id=request_id,
            deadline_s=STYLE_DEADLINE_S,
            max_attempts=2,
        )
        elapsed_ms = int((time.monotonic() - start) * 1000)
        try:
            payload = json.loads(resp.content.decode("utf-8", errors="strict"))
        except Exception:
            logger.warning(
                "maps_provider",
                operation="style",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904
        if not isinstance(payload, dict) or "version" not in payload:
            logger.warning(
                "maps_provider",
                operation="style",
                outcome="invalid_response",
                elapsed_ms=elapsed_ms,
                request_id=request_id,
            )
            raise ProviderRejected("Maps unavailable")  # noqa: B904
        logger.info(
            "maps_provider",
            operation="style",
            outcome="success",
            elapsed_ms=elapsed_ms,
            request_id=request_id,
        )
        return payload

    # ------------------------------------------------------------------
    # assets
    # ------------------------------------------------------------------
    async def get_asset(
        self,
        host: str,
        vetted_path: str,
        request_id: str,
    ) -> tuple[bytes, str, str | None]:
        """Fetch one vetted asset from *host* without following redirects.

        Returns ``(content, content_type, content_encoding)``. Raises
        MapsProviderError subclasses on failure.
        """
        start = time.monotonic()
        url = f"https://{host}/{vetted_path}"
        params = {"api_key": self._api_key}
        deadline = start + ASSET_DEADLINE_S
        last_err: MapsProviderError = ProviderUnavailable("Maps unavailable")
        attempt = 0
        while attempt < 2:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                last_err = ProviderTimeout("Maps unavailable")
                logger.warning(
                    "maps_provider",
                    operation="assets",
                    outcome="timeout",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
                break
            try:
                async with self._client(remaining) as client:
                    resp = await client.get(
                        url,
                        params=params,
                        headers=self._headers(request_id),
                    )
            except (
                httpx.TimeoutException,
                httpx.ConnectTimeout,
                httpx.ReadTimeout,
                httpx.WriteTimeout,
                httpx.PoolTimeout,
            ):
                last_err = ProviderTimeout("Maps unavailable")
                logger.warning(
                    "maps_provider",
                    operation="assets",
                    outcome="timeout",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
            except (httpx.TransportError, httpx.NetworkError, httpx.ConnectError):
                last_err = ProviderUnavailable("Maps unavailable")
                logger.warning(
                    "maps_provider",
                    operation="assets",
                    outcome="unavailable",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
            except TimeoutError:
                last_err = ProviderTimeout("Maps unavailable")
                logger.warning(
                    "maps_provider",
                    operation="assets",
                    outcome="timeout",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
            else:
                status = resp.status_code
                if status == 200:
                    if len(resp.content) > ASSET_MAX_BYTES:
                        logger.warning(
                            "maps_provider",
                            operation="assets",
                            outcome="invalid_response",
                            elapsed_ms=int((time.monotonic() - start) * 1000),
                            request_id=request_id,
                        )
                        raise ProviderRejected("Maps unavailable")  # noqa: B904
                    ctype = resp.headers.get("content-type", "").split(";", 1)[0].strip() or ""
                    # fallback to extension-derived type
                    if not ctype:
                        from app.services.maps.assets import content_type_for_path

                        ctype = content_type_for_path(vetted_path)
                    # httpx decodes transport content-encoding into
                    # resp.content; forwarding the upstream header would make
                    # browsers gunzip plain bytes (ERR_CONTENT_DECODING_FAILED
                    # on gzipped assets like sprite.json). Runtime-verified.
                    logger.info(
                        "maps_provider",
                        operation="assets",
                        outcome="success",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    return resp.content, ctype, None
                if status in (401, 403):
                    logger.warning(
                        "maps_provider",
                        operation="assets",
                        outcome="credential_rejected",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    raise ProviderRejected("Maps unavailable")  # noqa: B904
                if status == 429:
                    retry_after = _parse_retry_after(resp.headers.get("retry-after"))
                    logger.warning(
                        "maps_provider",
                        operation="assets",
                        outcome="quota",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    raise ProviderUnavailable("Maps unavailable", retry_after=retry_after)
                if 300 <= status < 400:
                    logger.warning(
                        "maps_provider",
                        operation="assets",
                        outcome="rejected",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    raise ProviderRejected("Maps unavailable")  # noqa: B904
                if 400 <= status < 500:
                    logger.warning(
                        "maps_provider",
                        operation="assets",
                        outcome="rejected",
                        elapsed_ms=int((time.monotonic() - start) * 1000),
                        request_id=request_id,
                    )
                    raise ProviderRejected("Maps unavailable")  # noqa: B904
                # 5xx retryable
                logger.warning(
                    "maps_provider",
                    operation="assets",
                    outcome="unavailable",
                    elapsed_ms=int((time.monotonic() - start) * 1000),
                    request_id=request_id,
                )
                last_err = ProviderUnavailable("Maps unavailable")
            attempt += 1
            if attempt >= 2:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                last_err = ProviderTimeout("Maps unavailable")
                break
            backoff = min(0.05 * attempt, max(0.0, remaining - 0.01))
            if backoff > 0:
                await asyncio.sleep(backoff)
        raise last_err
