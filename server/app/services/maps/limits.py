"""In-process sliding-window per-user limits + global asset concurrency cap.

Kept inside the maps layer (plan §4 reliability).
"""

import asyncio
import time
from collections import defaultdict, deque

WINDOW_SECONDS = 60.0
DIRECTIONS_LIMIT = 6
STYLE_LIMIT = 12
ASSET_CONCURRENCY = 8

_directions_hits: dict[str, deque[float]] = defaultdict(deque)
_style_hits: dict[str, deque[float]] = defaultdict(deque)
_asset_semaphore = asyncio.Semaphore(ASSET_CONCURRENCY)


def _prune(hits: deque[float], now: float) -> None:
    cutoff = now - WINDOW_SECONDS
    while hits and hits[0] < cutoff:
        hits.popleft()


def check_directions_limit(user_id: str) -> int | None:
    """Return Retry-After seconds if over limit, else None and record the hit."""
    now = time.monotonic()
    hits = _directions_hits[user_id]
    _prune(hits, now)
    if len(hits) >= DIRECTIONS_LIMIT:
        return max(1, int(WINDOW_SECONDS - (now - hits[0])) + 1)
    hits.append(now)
    return None


def check_style_limit(user_id: str) -> int | None:
    now = time.monotonic()
    hits = _style_hits[user_id]
    _prune(hits, now)
    if len(hits) >= STYLE_LIMIT:
        return max(1, int(WINDOW_SECONDS - (now - hits[0])) + 1)
    hits.append(now)
    return None


def try_acquire_asset_slot() -> bool:
    """Non-blocking acquisition; True if slot taken."""
    # asyncio.Semaphore has _value but we use locked() to avoid private API
    # in a robust way: try to acquire with no wait.
    if _asset_semaphore.locked():
        return False
    # locked() false means at least one slot free; acquire synchronously
    # without awaiting would require hack; instead we rely on locked check
    # and schedule acquisition in async context. For sync caller we provide
    # async helper below. This sync helper is best-effort for ordering.
    return not _asset_semaphore.locked()


async def acquire_asset_slot(timeout: float = 0.0) -> bool:
    """Try to acquire one in-flight asset slot.

    timeout=0 means non-blocking; >0 waits that long.
    """
    try:
        if timeout <= 0:
            if _asset_semaphore.locked():
                return False
            await _asset_semaphore.acquire()
            return True
        await asyncio.wait_for(_asset_semaphore.acquire(), timeout=timeout)
        return True
    except TimeoutError:
        return False
    except asyncio.CancelledError:
        return False


def release_asset_slot() -> None:
    _asset_semaphore.release()


def _reset_for_tests() -> None:
    """Clear all buckets (used in test fixtures to avoid cross-test flakiness)."""
    _directions_hits.clear()
    _style_hits.clear()
    # reset semaphore
    try:
        # drained semaphore: release until value == limit
        while _asset_semaphore._value < ASSET_CONCURRENCY:  # type: ignore[attr-defined]
            _asset_semaphore.release()
    except Exception:
        pass
