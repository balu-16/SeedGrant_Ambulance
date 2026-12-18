"""MapLibre style / TileJSON URL rewriting helpers.

Pure functions (no IO) so unit tests can assert rewriting without HTTP.
"""

import copy
import re
from urllib.parse import urlparse

_OLA_HOSTS = {"tiles.olakrutrim.com", "api.olamaps.io"}
ASSET_PREFIX = "/api/v1/maps/assets"


def _is_ola_url(url: str) -> bool:
    try:
        p = urlparse(url)
        if p.scheme == "https" and p.netloc in _OLA_HOSTS:
            return True
        # tolerate URLs without scheme/host that still look like Ola paths
        if url.startswith("https://api.olamaps.io/") or url.startswith("https://tiles.olakrutrim.com/"):
            return True
    except Exception:
        return False
    return False


def rewrite_ola_url(url: str) -> str:
    """Rewrite one Ola absolute URL to the SeedGrant relay prefix, or leave unchanged.

    Preserves the path verbatim (including {z}/{x}/{y} placeholders and
    sprite suffixes) and drops query/fragment (api_key etc.) — the relay
    re-attaches the key on the upstream leg.
    """
    if not isinstance(url, str) or not url:
        return url
    if url.startswith(ASSET_PREFIX + "/"):
        return url
    if not _is_ola_url(url):
        return url
    try:
        parsed = urlparse(url)
        path = parsed.path.lstrip("/")
        if not path:
            return url
        # preserve path as-is (no re-encoding of braces)
        return f"{ASSET_PREFIX}/{path}"
    except Exception:
        return url


def rewrite_style(style: dict) -> dict:
    """Return a copy of *style* with Ola URL fields rewritten to the relay."""
    if not isinstance(style, dict):
        return style
    out = copy.deepcopy(style)
    sources = out.get("sources")
    if isinstance(sources, dict):
        for src in sources.values():
            if not isinstance(src, dict):
                continue
            if isinstance(src.get("url"), str):
                src["url"] = rewrite_ola_url(src["url"])
            tiles = src.get("tiles")
            if isinstance(tiles, list):
                src["tiles"] = [
                    rewrite_ola_url(t) if isinstance(t, str) else t for t in tiles
                ]
    if isinstance(out.get("glyphs"), str):
        out["glyphs"] = rewrite_ola_url(out["glyphs"])
    if isinstance(out.get("sprite"), str):
        out["sprite"] = rewrite_ola_url(out["sprite"])
    return out


def rewrite_tilejson(tilejson: dict) -> dict:
    """Rewrite the ``tiles`` templates inside an upstream TileJSON document."""
    if not isinstance(tilejson, dict):
        return tilejson
    out = copy.deepcopy(tilejson)
    tiles = out.get("tiles")
    if isinstance(tiles, list):
        out["tiles"] = [rewrite_ola_url(t) if isinstance(t, str) else t for t in tiles]
    return out


# Sprite/chunk path validation helpers (used by the asset allowlist too)
_SPRITE_RE = re.compile(
    r"^(?:styles/default-light-standard/|tiles/vector/v1/styles/default-light-standard/)sprite(@2x)?\.(png|json)$"
)
