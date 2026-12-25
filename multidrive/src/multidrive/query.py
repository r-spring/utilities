"""Turn a caller's query into a Drive `q` expression.

Plain text becomes `fullText contains '<escaped>'`; anything that already looks
like Drive query syntax passes through unchanged. Either way `trashed = false` is
always ANDed on, plus optional mime and modified-after filters.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

# Signals that the caller wrote Drive `q` syntax rather than words to look for.
_Q_PATTERNS = [
    re.compile(r"\scontains\s", re.I),
    re.compile(r"[=<>]"),
    re.compile(r"\bmimeType\b", re.I),
    re.compile(r"\b(modifiedTime|createdTime|viewedByMeTime|sharedWithMeTime)\b", re.I),
    re.compile(r"\bparents\s+in\b|\bin\s+(parents|owners|writers|readers)\b", re.I),
    re.compile(r"\bfullText\b", re.I),
    re.compile(r"\bsharedWithMe\b"),
    re.compile(r"\b(properties|appProperties)\s+has\b", re.I),
]

MIME_ALIASES = {
    "doc": "application/vnd.google-apps.document",
    "docs": "application/vnd.google-apps.document",
    "document": "application/vnd.google-apps.document",
    "sheet": "application/vnd.google-apps.spreadsheet",
    "sheets": "application/vnd.google-apps.spreadsheet",
    "spreadsheet": "application/vnd.google-apps.spreadsheet",
    "slides": "application/vnd.google-apps.presentation",
    "presentation": "application/vnd.google-apps.presentation",
    "folder": "application/vnd.google-apps.folder",
    "form": "application/vnd.google-apps.form",
    "drawing": "application/vnd.google-apps.drawing",
    "pdf": "application/pdf",
}

_RELATIVE = re.compile(r"^\s*(\d+)\s*([hdw])\s*$", re.I)


def looks_like_q(query: str) -> bool:
    return any(p.search(query) for p in _Q_PATTERNS)


def escape(value: str) -> str:
    """Escape for a single-quoted Drive query literal: backslash first, then quote."""
    return value.replace("\\", "\\\\").replace("'", "\\'")


def normalize_mime(mime: str) -> str:
    mime = mime.strip()
    return MIME_ALIASES.get(mime.lower(), mime)


def normalize_time(value: str, now: datetime | None = None) -> str:
    """Accept `2026-01-31`, a full RFC 3339 timestamp, or a relative `7d` / `24h` / `2w`."""
    raw = value.strip()
    rel = _RELATIVE.match(raw)
    if rel:
        amount, unit = int(rel.group(1)), rel.group(2).lower()
        delta = {"h": timedelta(hours=amount), "d": timedelta(days=amount),
                 "w": timedelta(weeks=amount)}[unit]
        moment = (now or datetime.now(timezone.utc)) - delta
        return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError(
            f"modified_after {value!r} is not a date: use 2026-01-31, an RFC 3339 "
            "timestamp, or a relative value like 7d / 24h"
        ) from None
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
    return parsed.strftime("%Y-%m-%dT%H:%M:%S")


def build_q(
    query: str | None,
    mime: str | None = None,
    modified_after: str | None = None,
) -> str:
    parts: list[str] = []
    text = (query or "").strip()
    if text:
        if looks_like_q(text):
            parts.append(f"({text})")
        else:
            parts.append(f"fullText contains '{escape(text)}'")
    if mime:
        parts.append(f"mimeType = '{escape(normalize_mime(mime))}'")
    if modified_after:
        parts.append(f"modifiedTime > '{normalize_time(modified_after)}'")
    parts.append("trashed = false")
    return " and ".join(parts)


def uses_fulltext(q: str) -> bool:
    """Drive rejects orderBy on fullText queries; those must be sorted locally."""
    return bool(re.search(r"\bfullText\b", q, re.I))
