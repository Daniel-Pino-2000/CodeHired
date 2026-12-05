"""A per-client sliding-window rate limit for POST /agent/chat: each request can cost several model
calls, so one client must not spend the whole free tier.

In memory, for one process, like the pending-action store.
"""

import time
from collections import deque
from collections.abc import Callable
from threading import Lock


class RateLimiter:
    def __init__(
        self,
        max_requests: int,
        window_seconds: float = 60.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._max = max_requests
        self._window = window_seconds
        self._clock = clock
        self._lock = Lock()
        self._hits: dict[str, deque[float]] = {}

    def check(self, key: str) -> float | None:
        """Count one request for `key`. None when allowed, else the seconds to wait."""
        now = self._clock()
        with self._lock:
            # Drop clients with no request in the window, so the dict can't grow without bound
            for k in [k for k, h in self._hits.items() if not h or h[-1] <= now - self._window]:
                del self._hits[k]
            hits = self._hits.setdefault(key, deque())
            while hits and hits[0] <= now - self._window:
                hits.popleft()
            if len(hits) >= self._max:
                return max(hits[0] + self._window - now, 0.0)
            hits.append(now)
            return None
