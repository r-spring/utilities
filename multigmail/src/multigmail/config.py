"""Filesystem layout and tunables.

All state lives under one directory so the whole connector is portable: copy the
directory (or just re-supply the master key + store file) to another machine and
every account keeps working without a browser round-trip.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ENV_HOME = "MULTIGMAIL_HOME"
ENV_MASTER_KEY = "MULTIGMAIL_MASTER_KEY"
ENV_PASSPHRASE = "MULTIGMAIL_PASSPHRASE"
ENV_DOWNLOAD_DIR = "MULTIGMAIL_DOWNLOAD_DIR"

GMAIL_API = "https://gmail.googleapis.com/gmail/v1"
PEOPLE_API = "https://people.googleapis.com/v1"
TOKEN_URI = "https://oauth2.googleapis.com/token"
AUTH_URI = "https://accounts.google.com/o/oauth2/v2/auth"
REVOKE_URI = "https://oauth2.googleapis.com/revoke"

# Browser opened for the Google sign-in when --browser is not given.
DEFAULT_BROWSER = "edge" if os.name == "nt" else "default"

GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
USERINFO_EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email"
# Google has no drafts-only scope. gmail.compose also permits sending, so the
# "drafts only, never send" rule is enforced in code (GmailClient._call guard and
# tests/test_no_send.py), not by the grant.
COMPOSE_SCOPE = "https://www.googleapis.com/auth/gmail.compose"

# Opt-in "manage" tier (labels + filters). gmail.modify also permits send and trash;
# the connector exposes neither (GmailClient._guard allow-lists the exact endpoints).
MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify"
SETTINGS_BASIC_SCOPE = "https://www.googleapis.com/auth/gmail.settings.basic"

# Opt-in Google Contacts (People API) read tier. Read-only: the connector only
# calls the People endpoints listed in people.READ_PATHS, and it never creates,
# edits or deletes a contact. Granted per account with `auth add --contacts`.
CONTACTS_READONLY_SCOPE = "https://www.googleapis.com/auth/contacts.readonly"
CONTACTS_SCOPES = (CONTACTS_READONLY_SCOPE,)

READONLY_SCOPES = (GMAIL_READONLY_SCOPE, USERINFO_EMAIL_SCOPE)
DRAFT_SCOPES = (*READONLY_SCOPES, COMPOSE_SCOPE)
MANAGE_SCOPES = (*DRAFT_SCOPES, MODIFY_SCOPE, SETTINGS_BASIC_SCOPE)
# Every scope an account may hold. gmail.readonly is always required on top.
ALLOWED_SCOPES = frozenset(MANAGE_SCOPES + CONTACTS_SCOPES)


def home() -> Path:
    """Root of connector state. Honors MULTIGMAIL_HOME for tests and containers."""
    raw = os.environ.get(ENV_HOME)
    base = Path(raw).expanduser() if raw else Path.home() / ".config" / "multigmail"
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    return base


def store_path() -> Path:
    return home() / "accounts.enc"


def key_path() -> Path:
    return home() / "master.key"


def token_cache_path() -> Path:
    return home() / "tokens.enc"


def download_dir() -> Path:
    """The only directory gmail_get_attachment(save_to=...) may write into."""
    raw = os.environ.get(ENV_DOWNLOAD_DIR)
    path = Path(raw).expanduser() if raw else home() / "downloads"
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    return path


ENV_ATTACH_ROOTS = "MULTIGMAIL_ATTACH_ROOTS"


def attach_roots() -> list[Path]:
    """Folders a draft may attach local files from (os.pathsep separated).

    Default is ~/Documents only. A model can be steered by email text into
    naming a path, so attachments are read from these roots and nowhere else.
    """
    raw = os.environ.get(ENV_ATTACH_ROOTS)
    parts = [p for p in raw.split(os.pathsep) if p.strip()] if raw else ["~/Documents"]
    return [Path(p).expanduser().resolve() for p in parts]


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.environ[name])
    except (KeyError, ValueError):
        return default


@dataclass(frozen=True)
class Settings:
    """Runtime tunables. Defaults keep us well inside Gmail per-user quota."""

    # Concurrent message hydrations per account. Gmail allows 250 quota units/user/sec;
    # messages.get costs 5, so 8 in flight is comfortable.
    per_account_concurrency: int = field(
        default_factory=lambda: _int_env("MULTIGMAIL_ACCOUNT_CONCURRENCY", 8)
    )
    # Concurrent hydrations across all accounts.
    global_concurrency: int = field(
        default_factory=lambda: _int_env("MULTIGMAIL_GLOBAL_CONCURRENCY", 32)
    )
    # Ids hydrated per merge step. Keeps over-fetch bounded when one account dominates.
    hydrate_chunk: int = field(default_factory=lambda: _int_env("MULTIGMAIL_HYDRATE_CHUNK", 10))
    # Ids requested per Gmail list page.
    page_size: int = field(default_factory=lambda: _int_env("MULTIGMAIL_PAGE_SIZE", 50))
    max_retries: int = field(default_factory=lambda: _int_env("MULTIGMAIL_MAX_RETRIES", 4))
    request_timeout: float = 30.0
    # Refresh an access token this many seconds before Google expires it.
    token_skew: int = 120
    cursor_ttl: int = field(default_factory=lambda: _int_env("MULTIGMAIL_CURSOR_TTL", 900))
    max_attachment_bytes: int = field(
        default_factory=lambda: _int_env("MULTIGMAIL_MAX_ATTACHMENT_BYTES", 52_428_800)
    )


SETTINGS = Settings()
