"""Draft message construction.

Messages are built with `email.message.EmailMessage` under the stdlib default
policy, which raises ValueError on any CR/LF in a header value. That makes header
injection (for example a subject carrying "\\r\\nBcc: ...") fail loudly instead of
reaching Gmail.
"""

from __future__ import annotations

import base64
import html
import re
from email.message import EmailMessage
from email.policy import SMTP
from email.policy import default as DEFAULT_POLICY
from email.utils import formataddr, getaddresses

_ADDR_RE = re.compile(r"^[^@\s<>(),;:\"\[\]]+@[^@\s<>(),;:\"\[\]]+\.[^@\s<>(),;:\"\[\]]+$")
_REPLY_PREFIX = re.compile(r"^\s*re\s*:", re.IGNORECASE)


def normalize_addresses(value: str | list[str] | None, field: str) -> list[str]:
    """Parse and minimally validate a recipient list. Blank entries are ignored."""
    if value is None:
        return []
    items = [value] if isinstance(value, str) else list(value)
    out: list[str] = []
    for item in items:
        if not isinstance(item, str):
            raise ValueError(f"{field}: addresses must be strings")
        if "\r" in item or "\n" in item:
            raise ValueError(f"{field}: address contains a line break")
        if not item.strip():
            continue
        for name, addr in getaddresses([item]):
            if not _ADDR_RE.match(addr or ""):
                raise ValueError(f"{field}: invalid address {item!r}")
            out.append(formataddr((name, addr)) if name else addr)
    return out


def reply_subject(subject: str) -> str:
    subject = (subject or "").strip()
    return subject if _REPLY_PREFIX.match(subject) else f"Re: {subject}".rstrip()


def text_to_html(body: str) -> str:
    """Flowing HTML copy of a plain-text body: same line breaks, no wrapping.

    Gmail hard-wraps a plain-text-only draft at about 70 characters when a person
    opens it and sends it from the web or phone app. An HTML part prevents that.
    """
    text = body.replace("\r\n", "\n").strip("\n")
    lines = [
        html.escape(line, quote=False).replace("  ", "&nbsp; ") for line in text.split("\n")
    ]
    return '<div dir="ltr">' + "<br>\n".join(lines) + "</div>"


def build_message(
    sender: str,
    to: list[str],
    subject: str,
    body: str,
    cc: list[str] | None = None,
    bcc: list[str] | None = None,
    html_body: str | None = None,
    in_reply_to: str | None = None,
    references: str | None = None,
) -> EmailMessage:
    """Plain text plus an HTML part (`html_body`, or one made from `body`)."""
    msg = EmailMessage(policy=DEFAULT_POLICY)
    msg["From"] = sender
    if to:
        msg["To"] = ", ".join(to)
    if cc:
        msg["Cc"] = ", ".join(cc)
    if bcc:
        msg["Bcc"] = ", ".join(bcc)
    msg["Subject"] = subject or ""
    if in_reply_to:
        msg["In-Reply-To"] = in_reply_to
    if references:
        msg["References"] = references
    msg.set_content(body or "")
    if not html_body and body and body.strip():
        html_body = text_to_html(body)
    if html_body:
        msg.add_alternative(html_body, subtype="html")
    return msg


_FWD_PREFIX = re.compile(r"^\s*(fwd?|fw)\s*:", re.IGNORECASE)


def forward_subject(subject: str) -> str:
    subject = (subject or "").strip()
    return subject if _FWD_PREFIX.match(subject) else f"Fwd: {subject}".rstrip()


def forwarded_block(original: dict, body: str) -> str:
    """Gmail-style "Forwarded message" header block followed by the original body."""
    lines = ["---------- Forwarded message ---------"]
    for label, key in (("From", "from"), ("Date", "date"), ("Subject", "subject"),
                       ("To", "to"), ("Cc", "cc")):
        if original.get(key):
            lines.append(f"{label}: {original[key]}")
    return "\n".join(lines) + "\n\n" + (body or "")


def add_attachments(msg: EmailMessage, files: list[tuple[str, str, bytes]]) -> None:
    """Attach (name, mime, bytes) triples; turns the message into multipart/mixed."""
    for name, mime, data in files:
        maintype, _, subtype = (mime or "application/octet-stream").partition("/")
        if not subtype:
            maintype, subtype = "application", "octet-stream"
        msg.add_attachment(data, maintype=maintype, subtype=subtype, filename=name)


def encode_raw(msg: EmailMessage) -> str:
    """base64url RFC 5322 bytes with CRLF line endings, as Gmail's `raw` expects."""
    return base64.urlsafe_b64encode(msg.as_bytes(policy=SMTP)).decode("ascii")
