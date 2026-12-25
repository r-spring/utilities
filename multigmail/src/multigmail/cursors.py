"""Server-side pagination state.

A merged, newest-first view over N mailboxes cannot be resumed from Gmail's own
opaque page tokens alone: a page boundary in the merged stream usually falls in
the middle of some account's page. We therefore keep the partially consumed
per-account state here and hand the caller a short opaque handle.
"""

from __future__ import annotations

import secrets
import time
from dataclasses import dataclass, field
from typing import Any

from .config import SETTINGS
from .errors import CursorExpired


@dataclass
class CursorEntry:
    state: Any
    created_at: float = field(default_factory=time.time)


class CursorStore:
    def __init__(self, ttl: int | None = None, max_entries: int = 256):
        self.ttl = SETTINGS.cursor_ttl if ttl is None else ttl
        self.max_entries = max_entries
        self._entries: dict[str, CursorEntry] = {}

    def _evict(self) -> None:
        now = time.time()
        for key in [k for k, v in self._entries.items() if now - v.created_at > self.ttl]:
            del self._entries[key]
        while len(self._entries) > self.max_entries:
            oldest = min(self._entries, key=lambda k: self._entries[k].created_at)
            del self._entries[oldest]

    def put(self, state: Any) -> str:
        self._evict()
        token = secrets.token_urlsafe(12)
        self._entries[token] = CursorEntry(state)
        return token

    def take(self, token: str) -> Any:
        self._evict()
        entry = self._entries.pop(token, None)
        if entry is None:
            raise CursorExpired(
                "cursor is unknown or older than the retention window; re-run the search"
            )
        return entry.state
