"""Google encoded polyline helpers (precision-aware)."""

import math


def _decode_one_value(encoded: str, index: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        if index >= len(encoded):
            raise ValueError("truncated polyline value")
        b = ord(encoded[index]) - 63
        index += 1
        if b < 0 or b > 0x7e - 63 + 1:
            raise ValueError("invalid polyline character")
        result |= (b & 0x1F) << shift
        shift += 5
        if b < 0x20:
            break
        if shift > 63:
            raise ValueError("polyline value too large")
    # zigzag decode
    if result & 1:
        value = ~(result >> 1)
    else:
        value = result >> 1
    return value, index


def decode_polyline(encoded: str, precision: int = 5) -> list[tuple[float, float]]:
    """Decode a Google encoded polyline string to ordered (lat, lng) points.

    Precision 5 (=1e5) or 6 (=1e6) are supported (Ola overview_polyline).
    Raises ValueError on malformed input.
    """
    if not isinstance(encoded, str) or encoded == "":
        raise ValueError("empty polyline")
    if precision not in (5, 6):
        raise ValueError(f"unsupported polyline precision {precision}")
    factor = 10**precision
    points: list[tuple[float, float]] = []
    idx = 0
    lat = 0
    lng = 0
    n = len(encoded)
    while idx < n:
        dlat, idx = _decode_one_value(encoded, idx)
        lat += dlat
        dlng, idx = _decode_one_value(encoded, idx)
        lng += dlng
        la = lat / factor
        lo = lng / factor
        if not math.isfinite(la) or not math.isfinite(lo):
            raise ValueError("non-finite polyline coordinate")
        if not (-90 <= la <= 90 and -180 <= lo <= 180):
            raise ValueError("polyline coordinate out of range")
        points.append((la, lo))
    if not points:
        raise ValueError("empty polyline decode")
    return points


def _encode_one_value(value: int, out: list[str]) -> None:
    # zigzag
    if value < 0:
        z = (-value << 1) - 1  # e.g. -1 ->1, -2->3
    else:
        z = value << 1
    while z >= 0x20:
        out.append(chr(((z & 0x1F) | 0x20) + 63))
        z >>= 5
    out.append(chr(z + 63))


def encode_polyline(
    points: list[tuple[float, float]], precision: int = 5
) -> str:
    """Encode points to Google polyline string (inverse of decode_polyline)."""
    if precision not in (5, 6):
        raise ValueError(f"unsupported polyline precision {precision}")
    factor = 10**precision
    out: list[str] = []
    last_lat = 0
    last_lng = 0
    for lat, lng in points:
        cur_lat = int(round(lat * factor))
        cur_lng = int(round(lng * factor))
        _encode_one_value(cur_lat - last_lat, out)
        _encode_one_value(cur_lng - last_lng, out)
        last_lat = cur_lat
        last_lng = cur_lng
    return "".join(out)
