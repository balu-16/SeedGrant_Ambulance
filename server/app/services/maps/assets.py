"""Explicit allowlist for map-asset upstream requests.

Every resource_path must match exactly one pattern below; anything else
(including ``..``, absolute URLs, backslashes, double slashes or
unexpected segments) is rejected. Coordinates/filenames are validated
after the regex match and the surviving path is rebuilt onto a verified
Ola HTTPS host — the incoming value is never used as a URL verbatim.
"""

import re
from urllib.parse import unquote

_HOST_TILES = "tiles.olakrutrim.com"
_HOST_API = "api.olamaps.io"

# (compiled pattern, host, kind)
_PATTERNS: list[tuple[re.Pattern[str], str, str]] = [
    # vector tiles — API origin style
    (
        re.compile(
            r"^tiles/vector/v1/styles/default-light-standard/tiles/(?P<z>\d{1,2})/(?P<x>\d{1,7})/(?P<y>\d{1,7})\.pbf$"
        ),
        _HOST_API,
        "tile",
    ),
    # vector tiles — fixture / tiles origin style
    (
        re.compile(
            r"^styles/default-light-standard/tiles/(?P<z>\d{1,2})/(?P<x>\d{1,7})/(?P<y>\d{1,7})\.pbf$"
        ),
        _HOST_TILES,
        "tile",
    ),
    (
        re.compile(r"^tiles/(?P<z>\d{1,2})/(?P<x>\d{1,7})/(?P<y>\d{1,7})\.pbf$"),
        _HOST_TILES,
        "tile",
    ),
    # vector tiles — data-source TileJSON tile urls on the API origin
    # (rewritten TileJSON points at .../data/<name>/{z}/{x}/{y}.pbf)
    (
        re.compile(
            r"^tiles/vector/v1/data/(?P<name>[a-z0-9_-]{1,64})/(?P<z>\d{1,2})/(?P<x>\d{1,7})/(?P<y>\d{1,7})\.pbf$"
        ),
        _HOST_API,
        "tile",
    ),
    # glyphs — fixture origin
    (
        re.compile(
            r"^fonts/(?P<fontstack>[^/]+)/(?P<range>\d{1,4}-\d{1,4})\.pbf$"
        ),
        _HOST_TILES,
        "glyph",
    ),
    # glyphs — API origin variant
    (
        re.compile(
            r"^tiles/vector/v1/styles/default-light-standard/fonts/(?P<fontstack>[^/]+)/(?P<range>\d{1,4}-\d{1,4})\.pbf$"
        ),
        _HOST_API,
        "glyph",
    ),
    # glyphs — API origin v1 fonts path (rewritten style glyphs template)
    (
        re.compile(
            r"^tiles/vector/v1/fonts/(?P<fontstack>[^/]+)/(?P<range>\d{1,4}-\d{1,4})\.pbf$"
        ),
        _HOST_API,
        "glyph",
    ),
    # sprite — fixture origin
    (
        re.compile(r"^styles/default-light-standard/sprite(@2x)?\.(?P<ext>png|json)$"),
        _HOST_TILES,
        "sprite",
    ),
    # sprite — API origin variant
    (
        re.compile(
            r"^tiles/vector/v1/styles/default-light-standard/sprite(@2x)?\.(?P<ext>png|json)$"
        ),
        _HOST_API,
        "sprite",
    ),
    # nested TileJSON documents (source urls that point at a tile.json)
    (
        re.compile(r"^styles/default-light-standard/tiles\.json$"),
        _HOST_TILES,
        "tilejson",
    ),
    (
        re.compile(r"^tiles/vector/v1/styles/default-light-standard/tiles\.json$"),
        _HOST_API,
        "tilejson",
    ),
    (
        re.compile(r"^styles/default-light-standard/source\.json$"),
        _HOST_TILES,
        "tilejson",
    ),
    (
        re.compile(r"^tiles/vector/v1/styles/default-light-standard/source\.json$"),
        _HOST_API,
        "tilejson",
    ),
    # published style JSON itself (not normally served via assets, but harmless to allow)
    (
        re.compile(r"^styles/default-light-standard/style\.json$"),
        _HOST_TILES,
        "tilejson",
    ),
    (
        re.compile(r"^tiles/vector/v1/styles/default-light-standard/style\.json$"),
        _HOST_API,
        "tilejson",
    ),
    # TileJSON documents the published style's sources point at on the API
    # origin (planet / vectordata / street ...) — runtime-verified missing
    # pattern: without it every basemap source 404s through the proxy.
    (
        re.compile(r"^tiles/vector/v1/data/(?P<name>[a-z0-9_-]{1,64})\.json$"),
        _HOST_API,
        "tilejson",
    ),
]


class AssetRejected(ValueError):
    """Raised when a resource_path fails the allowlist."""

    def __init__(self, reason: str = "rejected"):
        super().__init__(reason)
        self.reason = reason


def validate_asset_path(resource_path: str) -> tuple[str, str, str]:
    """Validate *resource_path* and return ``(upstream_host, vetted_path, kind)``.

    ``resource_path`` is the FastAPI ``{resource_path:path}`` suffix after
    ``/api/v1/maps/assets/`` (no leading slash). The vetted path is rebuilt
    from *safe* segments only — slashes are single, no empty segments,
    no ``.``/``..``, no scheme, no query/fragment, no backslash.
    """
    if not resource_path or not isinstance(resource_path, str):
        raise AssetRejected("empty")
    if "\\" in resource_path:
        raise AssetRejected("backslash")
    if "://" in resource_path:
        raise AssetRejected("absolute_url")
    if resource_path.startswith("/"):
        raise AssetRejected("leading_slash")

    # URL-decode once (FastAPI already decodes, but %2e%2e etc must be caught)
    decoded = unquote(resource_path)
    if decoded != resource_path:
        # if decoding changed anything, re-validate the decoded form too
        if "://" in decoded or decoded.startswith("/") or "\\" in decoded:
            raise AssetRejected("encoded_forbidden")
    path = decoded.strip()
    if not path:
        raise AssetRejected("empty")
    if path.startswith("/") or "//" in path or path.endswith("/"):
        raise AssetRejected("slash_anomaly")
    if "?" in path or "#" in path:
        raise AssetRejected("query_fragment")
    segments = path.split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        raise AssetRejected("dot_segments")
    # no control characters (space allowed for glyph fontstack names)
    if any(ord(c) < 0x20 for c in path):
        raise AssetRejected("control_chars")

    for pattern, host, kind in _PATTERNS:
        m = pattern.match(path)
        if not m:
            continue
        # kind-specific coordinate/filename validation
        if kind == "tile":
            try:
                z = int(m.group("z"))
                x = int(m.group("x"))
                y = int(m.group("y"))
            except (KeyError, ValueError):
                raise AssetRejected("tile_coords") from None
            if not (0 <= z <= 22):
                raise AssetRejected("tile_z_range")
            limit = 1 << z
            if not (0 <= x < limit and 0 <= y < limit):
                raise AssetRejected("tile_xy_range")
            # coordinate string fields must be canonical (no leading zeros unless "0")
            for raw in (m.group("z"), m.group("x"), m.group("y")):
                if len(raw) > 1 and raw.startswith("0") and raw != "0":
                    raise AssetRejected("tile_leading_zero")
        elif kind == "glyph":
            fontstack = m.group("fontstack")
            if not fontstack or len(fontstack) > 64:
                raise AssetRejected("fontstack")
            rng = m.group("range")
            try:
                a_s, b_s = rng.split("-", 1)
                a, b = int(a_s), int(b_s)
                if not (0 <= a < b <= 65535):
                    raise AssetRejected("glyph_range")
            except AssetRejected:
                raise
            except Exception:
                raise AssetRejected("glyph_range") from None
        elif kind == "sprite":
            ext = m.group("ext") if "ext" in m.groupdict() else None
            if ext not in ("png", "json"):
                raise AssetRejected("sprite_ext")
        elif kind == "tilejson":
            pass
        # rebuild vetted path from matched segments (canonical form)
        return host, path, kind
    raise AssetRejected("no_pattern")


def content_type_for_path(vetted_path: str, fallback: str | None = None) -> str:
    v = vetted_path.lower()
    if v.endswith(".pbf"):
        return "application/vnd.mapbox-vector-tile"
    if v.endswith(".png"):
        return "image/png"
    if v.endswith(".json"):
        return "application/json"
    if fallback:
        # strip parameters
        return fallback.split(";", 1)[0].strip() or "application/octet-stream"
    return "application/octet-stream"
