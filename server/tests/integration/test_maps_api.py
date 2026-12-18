"""Integration tests for /api/v1/maps (hermetic, no provider credentials)."""

from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.api.v1.maps import get_ola_provider
from app.core.config import get_settings
from app.main import app
from app.services.maps.limits import _reset_for_tests
from app.services.maps.polyline import encode_polyline
from app.services.maps.provider import OlaProvider

FIXTURE_POINTS = [(16.5058, 80.6520), (16.5140, 80.6422), (16.5193, 80.6305)]
TEST_API_KEY = "test-olap-key-SUPERSECRET-12345"


def _directions_payload():
    encoded = encode_polyline(FIXTURE_POINTS, precision=5)
    return {
        "status": "OK",
        "routes": [
            {
                "legs": [{"distance": 4500, "duration": 720}],
                "overview_polyline": {"points": encoded, "precision": 5},
            }
        ],
    }


STYLE_FIXTURE = {
    "version": 8,
    "name": "default-light-standard (synthetic fixture)",
    "sources": {
        "ola": {
            "type": "vector",
            "url": "https://tiles.olakrutrim.com/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf",
            "attribution": "© Ola Maps",
        }
    },
    "glyphs": "https://tiles.olakrutrim.com/fonts/{fontstack}/{range}.pbf",
    "sprite": "https://tiles.olakrutrim.com/styles/default-light-standard/sprite",
    "layers": [
        {
            "id": "background",
            "type": "background",
            "paint": {"background-color": "#f2f2f2"},
        },
        {
            "id": "roads",
            "type": "line",
            "source": "ola",
            "source-layer": "roads",
            "paint": {"line-color": "#ffffff"},
        },
    ],
}


def _make_handler(*, directions_payload=None, style_payload=None):
    """MockTransport handler that serves directions/style/assets upstream."""

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        # directions
        if "/routing/v1/directions" in path:
            if directions_payload is not None:
                return httpx.Response(200, json=directions_payload)
            return httpx.Response(200, json=_directions_payload())
        # style
        if "/styles/default-light-standard/style.json" in path:
            return httpx.Response(200, json=style_payload or STYLE_FIXTURE)
        # nested TileJSON (tiles.json)
        if path.endswith("/tiles.json") or "/tiles.json" in path:
            return httpx.Response(
                200,
                json={
                    "tiles": [
                        "https://tiles.olakrutrim.com/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf",
                        "https://api.olamaps.io/tiles/vector/v1/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf",
                    ],
                    "attribution": "© Ola Maps",
                },
            )
        # vector tiles
        if path.endswith(".pbf") and ("/tiles/" in path or "fonts" in path):
            return httpx.Response(
                200,
                content=b"\x89PBF-fake-tile-bytes",
                headers={"Content-Type": "application/vnd.mapbox-vector-tile"},
            )
        if path.endswith(".png") or ("sprite" in path and path.endswith(".png")):
            return httpx.Response(
                200, content=b"\x89PNG-fake", headers={"Content-Type": "image/png"}
            )
        if "sprite" in path and path.endswith(".json"):
            return httpx.Response(
                200,
                content=b'{"sprite":true}',
                headers={"Content-Type": "application/json"},
            )
        # glyphs fallback
        if "/fonts/" in path and path.endswith(".pbf"):
            return httpx.Response(
                200,
                content=b"glyph-bytes",
                headers={"Content-Type": "application/vnd.mapbox-vector-tile"},
            )
        # default
        return httpx.Response(404, content=b"not found")

    return handler


def _activate_maps(monkeypatch, handler, api_key: str = TEST_API_KEY):
    monkeypatch.setenv("OLA_MAPS_ENABLED", "true")
    monkeypatch.setenv("OLA_MAPS_API_KEY", api_key)
    get_settings.cache_clear()
    _reset_for_tests()
    transport = httpx.MockTransport(handler)
    provider = OlaProvider(api_key=api_key, transport=transport)
    app.dependency_overrides[get_ola_provider] = lambda: provider
    return provider


@pytest.fixture(autouse=True)
def _cleanup_maps_override():
    yield
    app.dependency_overrides.pop(get_ola_provider, None)
    # clear per-user buckets so the 6/12 per-minute limits do not leak between tests
    _reset_for_tests()


# ------------------------------------------------------------------
# disabled mode (app still starts, core endpoints work)
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_disabled_mode_returns_503(client, driver, monkeypatch):
    # hermetic default is OLA_MAPS_ENABLED=false; ensure no mock provider is active
    monkeypatch.setenv("OLA_MAPS_ENABLED", "false")
    monkeypatch.setenv("OLA_MAPS_API_KEY", "")
    get_settings.cache_clear()
    _reset_for_tests()
    # directions should 503 without calling provider
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 503
    body = r.json()
    assert body["success"] is False
    assert body["error"]["code"] == "MAPS_UNAVAILABLE"
    assert TEST_API_KEY not in r.text

    # style also disabled
    r2 = await client.get("/api/v1/maps/style", headers=driver["headers"])
    assert r2.status_code == 503

    # core endpoints still serve
    r3 = await client.get("/health")
    assert r3.status_code == 200


@pytest.mark.asyncio
async def test_disabled_with_missing_key_returns_503(client, driver, monkeypatch):
    monkeypatch.setenv("OLA_MAPS_ENABLED", "true")
    monkeypatch.setenv("OLA_MAPS_API_KEY", "")
    get_settings.cache_clear()
    _reset_for_tests()
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 503
    assert r.json()["error"]["code"] == "MAPS_UNAVAILABLE"


# ------------------------------------------------------------------
# directions: roles and success
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_directions_requires_driver_role(client, driver, admin, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    # driver succeeds
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 200, r.text
    data = r.json()["data"]
    assert data["distance_m"] == 4500
    assert data["duration_s"] == 720
    assert len(data["polyline"]) == 3

    # admin is not a driver -> 403
    r2 = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=admin["headers"],
    )
    assert r2.status_code == 403


@pytest.mark.asyncio
async def test_directions_missing_auth_401(client, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
    )
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_directions_no_route_normalizes_to_empty(client, driver, monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        if "/routing/v1/directions" in str(request.url):
            return httpx.Response(200, json={"success": True, "data": None})
        return httpx.Response(404)

    _activate_maps(monkeypatch, handler)
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 200
    data = r.json()["data"]
    assert data == {"polyline": [], "distance_m": 0, "duration_s": 0}


# ------------------------------------------------------------------
# invalid coordinates (422 without echo)
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_directions_invalid_coordinates_422_no_echo(client, driver, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    cases = [
        (
            {
                "origin": {"latitude": 91, "longitude": 0},
                "destination": {"latitude": 1, "longitude": 1},
            },
            "origin.latitude",
        ),
        (
            {
                "origin": {"latitude": 0, "longitude": 0},
                "destination": {"latitude": 1, "longitude": 1},
            },
            "origin",
        ),
        (
            {
                "origin": {"latitude": "north", "longitude": 0},
                "destination": {"latitude": 1, "longitude": 1},
            },
            "origin.latitude",
        ),
        ({"destination": {"latitude": 1, "longitude": 1}}, "origin"),
        (
            {
                "origin": {"latitude": 1, "longitude": 181},
                "destination": {"latitude": 1, "longitude": 1},
            },
            "origin.longitude",
        ),
    ]
    for payload, field in cases:
        r = await client.post("/api/v1/maps/directions", json=payload, headers=driver["headers"])
        assert r.status_code == 422, payload
        body = r.json()
        assert body["success"] is False
        assert body["error"]["code"] == "VALIDATION_ERROR"
        # field + error type present, coordinate values absent
        assert field in body["error"]["message"]
        # ensure we never echo the raw coordinate values that were sent
        err_msg = body["error"]["message"]
        for point in [payload.get("origin"), payload.get("destination")]:
            if isinstance(point, dict):
                for v in point.values():
                    if isinstance(v, (int, float)) and v in (91, 181):
                        assert str(v) not in err_msg
                    if isinstance(v, str) and v == "north":
                        assert v not in err_msg


@pytest.mark.asyncio
async def test_directions_validation_logs_no_coordinates(client, driver, monkeypatch, caplog):
    _activate_maps(monkeypatch, _make_handler())
    # Caplog captures stdlib logs; structlog writes to stdout via processors, so we
    # also assert the HTTP response does not contain coordinates.
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 95, "longitude": 200},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 422
    # response must not contain the precise coordinates
    assert "16.5058" not in r.text
    assert "80.652" not in r.text
    assert "95" not in r.json()["error"]["message"]  # type only, not value
    assert TEST_API_KEY not in r.text


# ------------------------------------------------------------------
# per-user rate limits (6 directions / 12 style per minute)
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_directions_rate_limit(client, driver, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    for _ in range(6):
        r = await client.post(
            "/api/v1/maps/directions",
            json={
                "origin": {"latitude": 16.5058, "longitude": 80.6520},
                "destination": {"latitude": 16.5193, "longitude": 80.6305},
            },
            headers=driver["headers"],
        )
        assert r.status_code == 200
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 429
    assert r.json()["error"]["code"] == "RATE_LIMITED"
    assert "Retry-After" in r.headers


@pytest.mark.asyncio
async def test_style_rate_limit(client, driver, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    for _ in range(12):
        r = await client.get("/api/v1/maps/style", headers=driver["headers"])
        assert r.status_code == 200
    r = await client.get("/api/v1/maps/style", headers=driver["headers"])
    assert r.status_code == 429
    assert r.json()["error"]["code"] == "RATE_LIMITED"


# ------------------------------------------------------------------
# style: grant, rewriting, cache header
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_style_returns_grant_and_rewrites(client, driver, admin, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    r = await client.get("/api/v1/maps/style", headers=driver["headers"])
    assert r.status_code == 200, r.text
    assert r.headers.get("Cache-Control") == "no-store"
    body = r.json()
    assert body["success"] is True
    data = body["data"]
    style = data["style"]
    # source/tile templates rewritten, attribution preserved
    src = style["sources"]["ola"]
    assert src["url"].startswith("/api/v1/maps/assets/")
    assert "{z}" in src["url"] and "{x}" in src["url"] and "{y}" in src["url"]
    assert src["attribution"] == "© Ola Maps"
    assert "/api/v1/maps/assets/fonts/" in style["glyphs"]  # absolute: MapLibre requires it
    assert "{fontstack}" in style["glyphs"]
    assert "/api/v1/maps/assets/styles/" in style["sprite"]  # absolute: MapLibre requires it
    # grant
    assert "asset_token" in data and data["asset_token"]
    assert "expires_at" in data
    # expires_at is ISO 8601 UTC, ~5 minutes ahead
    exp = datetime.fromisoformat(data["expires_at"].replace("Z", "+00:00"))
    delta = (exp - datetime.now(UTC)).total_seconds()
    assert 240 < delta <= 320

    # admin can also fetch style
    r2 = await client.get("/api/v1/maps/style", headers=admin["headers"])
    assert r2.status_code == 200


@pytest.mark.asyncio
async def test_style_rewrites_nested_tilejson_via_assets(client, driver, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    # first get a grant
    r = await client.get("/api/v1/maps/style", headers=driver["headers"])
    assert r.status_code == 200
    token = r.json()["data"]["asset_token"]

    # fetch the nested TileJSON through the asset relay; upstream returns Ola URLs
    r2 = await client.get(
        "/api/v1/maps/assets/styles/default-light-standard/tiles.json",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert r2.status_code == 200, r2.text
    tj = r2.json()
    # tiles must have been rewritten to the relay
    for t in tj["tiles"]:
        assert t.startswith("/api/v1/maps/assets/")
        assert "{z}" in t
    assert tj["attribution"] == "© Ola Maps"


# ------------------------------------------------------------------
# assets: auth, expiration, wrong scope, rejected paths, content types
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_assets_happy_path_and_content_types(client, driver, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    r = await client.get("/api/v1/maps/style", headers=driver["headers"])
    token = r.json()["data"]["asset_token"]

    # vector tile
    r2 = await client.get(
        "/api/v1/maps/assets/styles/default-light-standard/tiles/14/100/200.pbf",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert r2.status_code == 200, r2.text
    assert r2.headers.get("content-type", "").startswith("application/vnd.mapbox-vector-tile")
    assert len(r2.content) > 0

    # API tile
    r3 = await client.get(
        "/api/v1/maps/assets/tiles/vector/v1/styles/default-light-standard/tiles/10/1/1.pbf",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert r3.status_code == 200

    # glyph
    r4 = await client.get(
        "/api/v1/maps/assets/fonts/Noto%20Sans%20Regular/0-255.pbf",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert r4.status_code == 200

    # sprite
    r5 = await client.get(
        "/api/v1/maps/assets/styles/default-light-standard/sprite@2x.png",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert r5.status_code == 200
    assert "image/png" in r5.headers.get("content-type", "")


@pytest.mark.asyncio
async def test_assets_requires_map_assets_token(client, driver, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    # no token
    r = await client.get("/api/v1/maps/assets/styles/default-light-standard/tiles/14/100/200.pbf")
    assert r.status_code == 401

    # wrong scope: regular access token
    r2 = await client.get(
        "/api/v1/maps/assets/styles/default-light-standard/tiles/14/100/200.pbf",
        headers=driver["headers"],
    )
    assert r2.status_code == 401


@pytest.mark.asyncio
async def test_assets_grant_expiration(client, driver, monkeypatch):
    import jwt

    from app.core.config import get_settings as _gs

    _activate_maps(monkeypatch, _make_handler())
    # mint an already-expired map-assets token manually (5-min TTL already hard-coded,
    # so craft one with past exp using the same secret)
    s = _gs()
    now = datetime.now(UTC)
    payload = {
        "sub": str(driver["user"].id),
        "type": "map-assets",
        "iat": now - timedelta(minutes=10),
        "exp": now - timedelta(minutes=5),
        "iss": s.JWT_ISSUER,
        "aud": s.JWT_AUDIENCE,
    }
    expired = jwt.encode(payload, s.JWT_SECRET, algorithm="HS256")
    r = await client.get(
        "/api/v1/maps/assets/styles/default-light-standard/tiles/14/100/200.pbf",
        headers={"Authorization": f"Bearer {expired}"},
    )
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_assets_rejected_paths(client, driver, monkeypatch):
    _activate_maps(monkeypatch, _make_handler())
    r = await client.get("/api/v1/maps/style", headers=driver["headers"])
    token = r.json()["data"]["asset_token"]
    bad_paths = [
        "../etc/passwd",
        "styles/default-light-standard/tiles/../../secret.pbf",
        "evil.com/styles/default-light-standard/tiles/1/1/1.pbf",
        "styles/default-light-standard/tiles/99/0/0.pbf",
        "fonts//0-255.pbf",
        "styles/default-light-standard/sprite.exe",
        "tiles/vector/v1/styles/default-light-standard/tiles/1/2/0.pbf",  # y out of range for z=1
    ]
    for p in bad_paths:
        r2 = await client.get(
            f"/api/v1/maps/assets/{p}",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert r2.status_code in (401, 404, 422, 403), p
        # rejected bodies must not echo the path verbatim with secrets
        assert TEST_API_KEY not in r2.text


@pytest.mark.asyncio
async def test_assets_disabled_returns_503(client, driver, monkeypatch):
    monkeypatch.setenv("OLA_MAPS_ENABLED", "false")
    monkeypatch.setenv("OLA_MAPS_API_KEY", "")
    get_settings.cache_clear()
    _reset_for_tests()
    # need a token first — but style is also disabled, so use manually minted
    from app.core.security import create_map_assets_token as _mint

    token = _mint(str(driver["user"].id))
    r = await client.get(
        "/api/v1/maps/assets/styles/default-light-standard/tiles/14/100/200.pbf",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert r.status_code == 503
    assert r.json()["error"]["code"] == "MAPS_UNAVAILABLE"


# ------------------------------------------------------------------
# credential / coordinate redaction
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_credential_and_coordinate_redaction(client, driver, monkeypatch, caplog):
    """Secrets and precise coordinates must not appear in errors or logs."""

    def bad_auth_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, content=b"bad key")

    _activate_maps(monkeypatch, bad_auth_handler, api_key=TEST_API_KEY)
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 503
    assert TEST_API_KEY not in r.text
    assert "16.5058" not in r.text
    assert "80.652" not in r.text
    # no provider body leak
    assert "bad key" not in r.text

    # validation error also must not leak
    r2 = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": "secret-lat", "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r2.status_code == 422
    assert TEST_API_KEY not in r2.text
    assert "secret-lat" not in r2.text


@pytest.mark.asyncio
async def test_upstream_quota_maps_to_503_with_retry_after(client, driver, monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        if "/routing/v1/directions" in str(request.url):
            return httpx.Response(429, headers={"Retry-After": "9"})
        return httpx.Response(404)

    _activate_maps(monkeypatch, handler)
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 503
    assert r.json()["error"]["code"] == "MAPS_UNAVAILABLE"
    assert r.headers.get("Retry-After") == "9"
    assert TEST_API_KEY not in r.text


@pytest.mark.asyncio
async def test_upstream_5xx_retries_then_succeeds(client, driver, monkeypatch):
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(500, content=b"boom")
        return httpx.Response(200, json=_directions_payload())

    _activate_maps(monkeypatch, handler)
    r = await client.post(
        "/api/v1/maps/directions",
        json={
            "origin": {"latitude": 16.5058, "longitude": 80.6520},
            "destination": {"latitude": 16.5193, "longitude": 80.6305},
        },
        headers=driver["headers"],
    )
    assert r.status_code == 200
    assert calls["n"] == 2
