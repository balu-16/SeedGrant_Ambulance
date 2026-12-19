"""Unit tests for the Ola provider adapter (no credentials, MockTransport)."""


import httpx
import pytest

from app.services.maps.assets import AssetRejected, validate_asset_path
from app.services.maps.polyline import decode_polyline, encode_polyline
from app.services.maps.provider import (
    OlaProvider,
    ProviderRejected,
    ProviderTimeout,
    ProviderUnavailable,
)
from app.services.maps.rewriter import filter_missing_source_layers, rewrite_style

FIXTURE_POINTS = [(16.5058, 80.6520), (16.5140, 80.6422), (16.5193, 80.6305)]


def _directions_payload(points=None, legs=None, **kwargs):
    """Build a provider-style directions JSON payload for tests."""
    if points is None:
        points = FIXTURE_POINTS
    encoded = encode_polyline(points, precision=5)
    if legs is None:
        legs = [{"distance": 4500, "duration": 720}]
    return {
        "status": "OK",
        "routes": [
            {
                "legs": legs,
                "overview_polyline": {"points": encoded, "precision": 5},
            }
        ],
    }


def _provider(handler, api_key: str = "test-key"):
    transport = httpx.MockTransport(handler)
    return OlaProvider(api_key=api_key, transport=transport)


# ------------------------------------------------------------------
# decode / encode round-trip
# ------------------------------------------------------------------


def test_polyline_roundtrip():
    encoded = encode_polyline(FIXTURE_POINTS, precision=5)
    decoded = decode_polyline(encoded, precision=5)
    assert len(decoded) == 3
    for (lat, lng), (ela, elo) in zip(FIXTURE_POINTS, decoded, strict=True):
        assert abs(lat - ela) < 1e-4
        assert abs(lng - elo) < 1e-4


def test_polyline_precision6_roundtrip():
    pts = [(12.9716, 77.5946), (12.9717, 77.5947)]
    encoded = encode_polyline(pts, precision=6)
    decoded = decode_polyline(encoded, precision=6)
    assert len(decoded) == 2
    for (lat, lng), (ela, elo) in zip(pts, decoded, strict=True):
        assert abs(lat - ela) < 1e-5
        assert abs(lng - elo) < 1e-5


def test_decode_rejects_empty():
    with pytest.raises(ValueError):
        decode_polyline("", precision=5)


def test_decode_rejects_out_of_range():
    # encode a point outside lat range would be rejected on decode
    encoded = encode_polyline([(100.0, 0.0)], precision=5)
    with pytest.raises(ValueError):
        decode_polyline(encoded, precision=5)


# ------------------------------------------------------------------
# multi-leg summation + decoded coordinates
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_multi_leg_summation():
    legs = [
        {"distance": 1000, "duration": 200},
        {"distance": 2500, "duration": 400},
    ]
    payload = _directions_payload(legs=legs)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert "/routing/v1/directions" in str(request.url)
        return httpx.Response(200, json=payload)

    provider = _provider(handler)
    result = await provider.get_directions((16.5058, 80.6520), (16.5193, 80.6305), "req-1")
    assert result["distance_m"] == 3500
    assert result["duration_s"] == 600
    assert len(result["polyline"]) == 3


@pytest.mark.asyncio
async def test_decoded_coordinates_match_fixture():
    payload = _directions_payload()
    # ensure the helper produced the synthetic fixture numbers
    assert payload["routes"][0]["legs"][0]["distance"] == 4500
    provider = _provider(lambda r: httpx.Response(200, json=payload))
    result = await provider.get_directions((16.5058, 80.6520), (16.5193, 80.6305), "req-2")
    assert result["distance_m"] == 4500
    assert result["duration_s"] == 720
    assert result["polyline"][0] == {"latitude": 16.5058, "longitude": 80.6520}
    assert len(result["polyline"]) == 3


@pytest.mark.asyncio
async def test_polyline_string_form():
    encoded = encode_polyline(FIXTURE_POINTS, precision=5)
    payload = {
        "status": "OK",
        "routes": [
            {"legs": [{"distance": 100, "duration": 10}], "overview_polyline": encoded},
        ],
    }
    provider = _provider(lambda r: httpx.Response(200, json=payload))
    result = await provider.get_directions((0.0, 0.0), (0.0, 0.0), "req")
    assert len(result["polyline"]) == 3


@pytest.mark.asyncio
async def test_polyline_missing_is_invalid():
    payload = {"status": "OK", "routes": [{"legs": [{"distance": 100, "duration": 10}]}]}
    provider = _provider(lambda r: httpx.Response(200, json=payload))
    with pytest.raises(ProviderRejected):
        await provider.get_directions((0, 0), (1, 1), "req")


# ------------------------------------------------------------------
# no-route
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_no_route_data_null():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"success": True, "data": None})

    provider = _provider(handler)
    result = await provider.get_directions((16.5058, 80.6520), (16.5193, 80.6305), "req")
    assert result == {"polyline": [], "distance_m": 0, "duration_s": 0}


# ------------------------------------------------------------------
# timeout / 429 / malformed / bad auth / retry
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_timeout_maps_to_provider_timeout():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("timed out", request=request)

    provider = _provider(handler)
    with pytest.raises(ProviderTimeout):
        await provider.get_directions((0, 0), (1, 1), "req")


@pytest.mark.asyncio
async def test_quota_429_maps_to_unavailable_with_retry_after():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, headers={"Retry-After": "7"})

    provider = _provider(handler)
    with pytest.raises(ProviderUnavailable) as ei:
        await provider.get_directions((0, 0), (1, 1), "req")
    assert ei.value.retry_after == 7.0


@pytest.mark.asyncio
async def test_quota_429_without_header():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429)

    provider = _provider(handler)
    with pytest.raises(ProviderUnavailable):
        await provider.get_directions((0, 0), (1, 1), "req")


@pytest.mark.asyncio
async def test_malformed_json_is_rejected():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, content=b"not-json{{{", headers={"Content-Type": "application/json"}
        )

    provider = _provider(handler)
    with pytest.raises(ProviderRejected):
        await provider.get_directions((0, 0), (1, 1), "req")


@pytest.mark.asyncio
async def test_malformed_missing_routes_is_rejected():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"status": "OK", "routes": []})

    provider = _provider(handler)
    with pytest.raises(ProviderRejected):
        await provider.get_directions((0, 0), (1, 1), "req")


@pytest.mark.asyncio
async def test_bad_upstream_auth_is_rejected():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401)

    provider = _provider(handler)
    with pytest.raises(ProviderRejected):
        await provider.get_directions((0, 0), (1, 1), "req")


@pytest.mark.asyncio
async def test_upstream_403_is_rejected():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403)

    provider = _provider(handler)
    with pytest.raises(ProviderRejected):
        await provider.get_directions((0, 0), (1, 1), "req")


@pytest.mark.asyncio
async def test_bounded_retry_on_5xx_then_success():
    calls = {"n": 0}
    payload = _directions_payload()

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(500, content=b"boom")
        return httpx.Response(200, json=payload)

    provider = _provider(handler)
    result = await provider.get_directions((16.5058, 80.6520), (16.5193, 80.6305), "req")
    assert result["distance_m"] == 4500
    assert calls["n"] == 2


@pytest.mark.asyncio
async def test_bounded_retry_caps_at_two_attempts():
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(503, content=b"down")

    provider = _provider(handler)
    with pytest.raises(ProviderUnavailable):
        await provider.get_directions((0, 0), (1, 1), "req")
    assert calls["n"] == 2  # one retry, not infinite


@pytest.mark.asyncio
async def test_4xx_no_retry():
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(400)

    provider = _provider(handler)
    with pytest.raises(ProviderRejected):
        await provider.get_directions((0, 0), (1, 1), "req")
    assert calls["n"] == 1


@pytest.mark.asyncio
async def test_request_params_and_headers():
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["url"] = str(request.url)
        captured["method"] = request.method
        captured["headers"] = dict(request.headers)
        payload = _directions_payload()
        return httpx.Response(200, json=payload)

    provider = _provider(handler, api_key="secret-key-xyz")
    await provider.get_directions((16.5058, 80.6520), (16.5193, 80.6305), "my-req-id-123")
    assert (
        "origin=16.5058%2C80.652" in captured["url"]
        or "origin=16.5058,80.652" in captured["url"]
    )
    assert (
        "destination=16.5193%2C80.6305" in captured["url"]
        or "destination=16.5193,80.6305" in captured["url"]
    )
    assert "mode=driving" in captured["url"]
    assert "overview=full" in captured["url"]
    assert "steps=false" in captured["url"]
    assert "alternatives=false" in captured["url"]
    assert "api_key=secret-key-xyz" in captured["url"]
    # request id on wire
    assert captured["headers"].get("x-request-id") == "my-req-id-123"


# ------------------------------------------------------------------
# style fetching
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_style_fetches_and_validates():
    style = {
        "version": 8,
        "name": "default-light-standard",
        "sources": {
            "ola": {
                "type": "vector",
                "url": "https://tiles.olakrutrim.com/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf",
            }
        },
        "glyphs": "https://tiles.olakrutrim.com/fonts/{fontstack}/{range}.pbf",
        "sprite": "https://tiles.olakrutrim.com/styles/default-light-standard/sprite",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        assert "style.json" in str(request.url)
        return httpx.Response(200, json=style)

    provider = _provider(handler)
    result = await provider.get_style("req")
    assert result["version"] == 8


@pytest.mark.asyncio
async def test_style_malformed_is_rejected():
    provider = _provider(lambda r: httpx.Response(200, json={"bad": 1}))
    with pytest.raises(ProviderRejected):
        await provider.get_style("req")


# ------------------------------------------------------------------
# asset allowlist
# ------------------------------------------------------------------


def test_asset_allowlist_accepts_tile():
    host, path, kind = validate_asset_path("styles/default-light-standard/tiles/14/100/200.pbf")
    assert kind == "tile"
    assert host in ("tiles.olakrutrim.com", "api.olamaps.io")
    assert path == "styles/default-light-standard/tiles/14/100/200.pbf"


def test_asset_allowlist_accepts_api_tile():
    host, path, kind = validate_asset_path(
        "tiles/vector/v1/styles/default-light-standard/tiles/10/1/1.pbf"
    )
    assert kind == "tile"
    assert host == "api.olamaps.io"


def test_asset_allowlist_accepts_glyph():
    host, path, kind = validate_asset_path("fonts/Noto Sans Regular/0-255.pbf")
    assert kind == "glyph"


def test_asset_allowlist_accepts_sprite():
    host, path, kind = validate_asset_path("styles/default-light-standard/sprite@2x.png")
    assert kind == "sprite"


def test_asset_allowlist_rejects_traversal():
    with pytest.raises(AssetRejected):
        validate_asset_path("../etc/passwd")
    with pytest.raises(AssetRejected):
        validate_asset_path("styles/default-light-standard/tiles/../../secret.pbf")


def test_asset_allowlist_rejects_arbitrary():
    with pytest.raises(AssetRejected):
        validate_asset_path("evil.com/styles/default-light-standard/tiles/1/1/1.pbf")
    with pytest.raises(AssetRejected):
        validate_asset_path("tiles/99/999999/999999.pbf")
    with pytest.raises(AssetRejected):
        validate_asset_path("fonts//0-255.pbf")
    with pytest.raises(AssetRejected):
        validate_asset_path("styles/default-light-standard/sprite.exe")


def test_asset_tile_coordinate_bounds():
    with pytest.raises(AssetRejected):
        validate_asset_path("styles/default-light-standard/tiles/24/0/0.pbf")
    with pytest.raises(AssetRejected):
        validate_asset_path("styles/default-light-standard/tiles/1/2/0.pbf")


# ------------------------------------------------------------------
# style rewriter
# ------------------------------------------------------------------


def test_rewrite_style():
    style = {
        "version": 8,
        "sources": {
            "ola": {
                "type": "vector",
                "url": "https://tiles.olakrutrim.com/styles/default-light-standard/tiles.json",
                "tiles": ["https://tiles.olakrutrim.com/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf"],
                "attribution": "© Ola Maps",
            }
        },
        "glyphs": "https://tiles.olakrutrim.com/fonts/{fontstack}/{range}.pbf",
        "sprite": "https://tiles.olakrutrim.com/styles/default-light-standard/sprite",
    }
    out = rewrite_style(style)
    assert out["sources"]["ola"]["url"] == (
        "/api/v1/maps/assets/styles/default-light-standard/tiles.json"
    )
    assert out["sources"]["ola"]["tiles"][0] == (
        "/api/v1/maps/assets/styles/default-light-standard/tiles/{z}/{x}/{y}.pbf"
    )
    assert out["glyphs"] == "/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf"
    assert out["sprite"] == "/api/v1/maps/assets/styles/default-light-standard/sprite"
    assert out["sources"]["ola"]["attribution"] == "© Ola Maps"


def test_rewrite_preserves_sprite_suffix_and_placeholders():
    style = {
        "version": 8,
        "sprite": "https://api.olamaps.io/tiles/vector/v1/styles/default-light-standard/sprite",
    }
    out = rewrite_style(style)
    expected = "/api/v1/maps/assets/tiles/vector/v1/styles/default-light-standard/sprite"
    assert out["sprite"] == expected


def test_filter_missing_source_layers_and_data_tilejson_patterns():
    # Runtime-verified live mismatch: published style references source-layers
    # the TileJSONs don't provide (3d_model, landuse); MapLibre aborts on them.
    style = {
        "version": 8,
        "layers": [
            {"id": "background", "type": "background"},
            {"id": "landuse", "source": "openmaptiles", "source-layer": "landuse"},
            {"id": "water", "source": "openmaptiles", "source-layer": "water"},
            {"id": "3d_model_data", "source": "vectordata", "source-layer": "3d_model"},
            {"id": "hyper", "source": "vectordata", "source-layer": "hyperchargers"},
            {"id": "street", "source": "street", "source-layer": "street"},
        ],
    }
    available = {
        "openmaptiles": {"water", "building"},
        "vectordata": {"hyperchargers"},
        "street": {"street"},
    }
    out = filter_missing_source_layers(style, available)
    # vectordata layers are dropped wholesale (hypercharger POI only;
    # its tile endpoint 503s intermittently and aborts the whole style)
    assert [layer["id"] for layer in out["layers"]] == ["background", "water", "street"]
    # original untouched
    assert len(style["layers"]) == 6
    # data TileJSON + data tiles + v1 fonts paths validate (live style shapes)
    assert validate_asset_path("tiles/vector/v1/data/planet.json")[2] == "tilejson"
    assert validate_asset_path("tiles/vector/v1/data/planet/14/100/200.pbf")[2] == "tile"
    assert validate_asset_path("tiles/vector/v1/fonts/Open Sans/0-255.pbf")[2] == "glyph"


def test_filter_drops_vectordata_source_unconditionally():
    # Even when no TileJSON could be fetched (available={}), the vectordata
    # source entry and its layers must go: MapLibre fetches the TileJSON on
    # source add regardless of layers, and its failures abort the style.
    style = {
        "version": 8,
        "sources": {
            "vectordata": {"type": "vector", "url": "/api/v1/maps/assets/x.json"},
            "openmaptiles": {"type": "vector", "url": "/api/v1/maps/assets/y.json"},
        },
        "layers": [
            {"id": "hyper", "source": "vectordata", "source-layer": "hyperchargers"},
            {"id": "water", "source": "openmaptiles", "source-layer": "water"},
        ],
    }
    out = filter_missing_source_layers(style, {})
    assert "vectordata" not in out["sources"]
    assert "openmaptiles" in out["sources"]
    assert [layer["id"] for layer in out["layers"]] == ["water"]
    assert "vectordata" in style["sources"]  # original untouched


def test_rewrite_style_base_url_absolutizes_sprite_and_glyphs_only():
    style = {
        "version": 8,
        "glyphs": "https://tiles.olakrutrim.com/fonts/{fontstack}/{range}.pbf",
        "sprite": "https://api.olamaps.io/tiles/vector/v1/styles/default-light-standard/sprite",
        "sources": {
            "ola": {
                "type": "vector",
                "url": "https://api.olamaps.io/tiles/vector/v1/data/planet.json",
            }
        },
    }
    out = rewrite_style(style, base_url="https://api.example.com/")
    assert out["sprite"] == (
        "https://api.example.com/api/v1/maps/assets/"
        "tiles/vector/v1/styles/default-light-standard/sprite"
    )
    assert out["glyphs"] == "https://api.example.com/api/v1/maps/assets/fonts/{fontstack}/{range}.pbf"
    # sources stay relative (worker-resolved by clients via transformRequest)
    assert out["sources"]["ola"]["url"] == "/api/v1/maps/assets/tiles/vector/v1/data/planet.json"
    # without base_url, sprite/glyphs remain relative rewritten paths
    rel = rewrite_style(style)
    assert rel["sprite"].startswith("/api/v1/maps/assets/")
    assert rel["glyphs"].startswith("/api/v1/maps/assets/")
