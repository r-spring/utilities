"""Gmail payload -> compact records.

Output shapes are deliberately terse: these records are consumed by a model, and
every redundant key costs context on a fan-out that can return hundreds of rows.
"""

from __future__ import annotations

import base64
import re
from datetime import datetime, timezone
from html.parser import HTMLParser
from typing import ClassVar

UID_SEP = ":"
SUMMARY_HEADERS = ("From", "To", "Cc", "Bcc", "Subject", "Date", "Message-ID", "List-Id")


def make_uid(alias: str, message_id: str) -> str:
    """Stable cross-account handle. Every id we hand out routes back to one mailbox."""
    return f"{alias}{UID_SEP}{message_id}"


def split_uid(uid: str) -> tuple[str, str]:
    alias, sep, message_id = uid.partition(UID_SEP)
    if not sep or not message_id:
        raise ValueError(f"malformed uid {uid!r}; expected '<account>{UID_SEP}<message_id>'")
    return alias, message_id


def b64url_decode(data: str) -> bytes:
    if not data:
        return b""
    padded = data + "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(padded.encode())


def headers_of(payload: dict) -> dict[str, str]:
    """Lowercase header map. Later duplicates lose, matching Gmail's own display."""
    out: dict[str, str] = {}
    for header in payload.get("headers", []) or []:
        name = header.get("name", "").lower()
        if name not in out:
            out[name] = header.get("value", "")
    return out


def iso_date(internal_date: str | int | None) -> str | None:
    if internal_date in (None, ""):
        return None
    try:
        seconds = int(internal_date) / 1000
    except (TypeError, ValueError):
        return None
    return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat().replace("+00:00", "Z")


class _TextExtractor(HTMLParser):
    _SKIP: ClassVar[set[str]] = {"script", "style", "head"}
    _BLOCK: ClassVar[set[str]] = {
        "br", "p", "div", "tr", "li", "h1", "h2", "h3", "table", "blockquote",
    }

    def __init__(self):
        super().__init__()
        self.chunks: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag, attrs):
        if tag in self._SKIP:
            self._skip_depth += 1
        elif tag in self._BLOCK:
            self.chunks.append("\n")

    def handle_endtag(self, tag):
        if tag in self._SKIP and self._skip_depth:
            self._skip_depth -= 1
        elif tag in self._BLOCK:
            self.chunks.append("\n")

    def handle_data(self, data):
        if not self._skip_depth:
            self.chunks.append(data)

    def text(self) -> str:
        joined = "".join(self.chunks)
        return re.sub(r"\n{3,}", "\n\n", joined).strip()


def html_to_text(html: str) -> str:
    parser = _TextExtractor()
    try:
        parser.feed(html)
        parser.close()
    except Exception:
        return re.sub(r"<[^>]+>", " ", html)
    return parser.text()


def walk_parts(payload: dict):
    """Depth-first walk over a MIME tree, including nested message/rfc822 parts."""
    stack = [payload]
    while stack:
        part = stack.pop()
        yield part
        stack.extend(reversed(part.get("parts", []) or []))


def extract_body(payload: dict, max_chars: int = 20_000) -> dict:
    """Return the best-effort plain text body plus attachment descriptors."""
    plain: list[str] = []
    html: list[str] = []
    attachments: list[dict] = []

    for part in walk_parts(payload):
        mime = part.get("mimeType", "")
        body = part.get("body", {}) or {}
        filename = part.get("filename") or ""
        if body.get("attachmentId") and filename:
            attachments.append(
                {
                    "id": body["attachmentId"],
                    "name": filename,
                    "mime": mime,
                    "size": body.get("size", 0),
                }
            )
            continue
        data = body.get("data")
        if not data:
            continue
        try:
            text = b64url_decode(data).decode("utf-8", errors="replace")
        except Exception:
            continue
        if mime == "text/plain":
            plain.append(text)
        elif mime == "text/html":
            html.append(text)

    text = "\n".join(plain).strip() or html_to_text("\n".join(html)).strip()
    truncated = len(text) > max_chars
    return {
        "body": text[:max_chars],
        "truncated": truncated,
        "attachments": attachments,
    }


def summarize(
    message: dict, alias: str, include_body: bool = False, max_chars: int = 20_000
) -> dict:
    """One search-result row."""
    payload = message.get("payload", {}) or {}
    head = headers_of(payload)
    labels = message.get("labelIds", []) or []
    record = {
        "uid": make_uid(alias, message.get("id", "")),
        "acct": alias,
        "thread": message.get("threadId"),
        "date": iso_date(message.get("internalDate")),
        "from": head.get("from"),
        "to": head.get("to"),
        "subject": head.get("subject"),
        "snippet": message.get("snippet"),
        "labels": labels,
        "unread": "UNREAD" in labels,
        "size": message.get("sizeEstimate"),
    }
    if head.get("cc"):
        record["cc"] = head["cc"]
    if head.get("list-id"):
        record["list"] = head["list-id"]
    if include_body:
        record.update(extract_body(payload, max_chars))
    else:
        names = [
            (part.get("filename") or "")
            for part in walk_parts(payload)
            if (part.get("body", {}) or {}).get("attachmentId") and part.get("filename")
        ]
        if names:
            record["attachments"] = names
    return {k: v for k, v in record.items() if v not in (None, [], "")}


def sort_key(message: dict) -> int:
    """Newest-first ordering key, tolerant of a missing internalDate."""
    try:
        return int(message.get("internalDate") or 0)
    except (TypeError, ValueError):
        return 0
