"""Filesystem layout, endpoints, scopes and tunables.

All state lives under one directory (MULTIDRIVE_HOME), separate from multigmail's
store, so the two connectors never share or overwrite each other's secrets.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ENV_HOME = "MULTIDRIVE_HOME"
ENV_MASTER_KEY = "MULTIDRIVE_MASTER_KEY"
ENV_PASSPHRASE = "MULTIDRIVE_PASSPHRASE"

# multigmail's own names, used only to import its configured OAuth client.
MULTIGMAIL_ENV_HOME = "MULTIGMAIL_HOME"
MULTIGMAIL_ENV_MASTER_KEY = "MULTIGMAIL_MASTER_KEY"
MULTIGMAIL_ENV_PASSPHRASE = "MULTIGMAIL_PASSPHRASE"

DRIVE_HOST = "www.googleapis.com"
DRIVE_API = f"https://{DRIVE_HOST}/drive/v3"
# Write tier only: file content goes to the upload endpoint, Google Docs edits to Docs.
UPLOAD_API = f"https://{DRIVE_HOST}/upload/drive/v3"
DOCS_HOST = "docs.googleapis.com"
DOCS_API = f"https://{DOCS_HOST}/v1"
TOKEN_URI = "https://oauth2.googleapis.com/token"
AUTH_URI = "https://accounts.google.com/o/oauth2/v2/auth"
REVOKE_URI = "https://oauth2.googleapis.com/revoke"

# Browser opened for the Google sign-in when --browser is not given.
DEFAULT_BROWSER = "edge" if os.name == "nt" else "default"

# The default tier: the only scope requested or accepted unless the account holder
# opts in to writing with `multidrive auth add --write`.
DRIVE_READONLY_SCOPE = "https://www.googleapis.com/auth/drive.readonly"
SCOPES = (DRIVE_READONLY_SCOPE,)
ALLOWED_SCOPES = frozenset(SCOPES)
# The write tier: opt in, per account, OAuth accounts only. Full `drive` is the
# narrowest scope that lets an app change a file it did not create.
DRIVE_WRITE_SCOPE = "https://www.googleapis.com/auth/drive"
WRITE_SCOPES = (DRIVE_WRITE_SCOPE,)
WRITE_ALLOWED_SCOPES = frozenset({DRIVE_READONLY_SCOPE, DRIVE_WRITE_SCOPE})
# Process-wide kill switch for the write tools: MULTIDRIVE_WRITE=off.
ENV_WRITE = "MULTIDRIVE_WRITE"
# Identity scopes Google may echo back in a token response. They grant no Drive
# access, so they are dropped rather than rejected.
IGNORABLE_SCOPES = frozenset(
    {
        "openid",
        "email",
        "profile",
        "https://www.googleapis.com/auth/userinfo.email",
        "https://www.googleapis.com/auth/userinfo.profile",
    }
)


def home() -> Path:
    """Root of connector state. Honors MULTIDRIVE_HOME for tests and containers."""
    raw = os.environ.get(ENV_HOME)
    base = Path(raw).expanduser() if raw else Path.home() / ".config" / "multidrive"
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    return base


def multigmail_home() -> Path:
    """Where multigmail keeps its store (read only; multidrive never writes there)."""
    raw = os.environ.get(MULTIGMAIL_ENV_HOME)
    return Path(raw).expanduser() if raw else Path.home() / ".config" / "multigmail"


def store_path() -> Path:
    return home() / "accounts.enc"


def key_path() -> Path:
    return home() / "master.key"


def token_cache_path() -> Path:
    return home() / "tokens.enc"


def downloads_dir() -> Path:
    return home() / "downloads"


def backups_dir() -> Path:
    """Where drive_replace saves the previous copy of a file before changing it."""
    return home() / "backups"


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.environ[name])
    except (KeyError, ValueError):
        return default


def _flag_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in {"0", "off", "false", "no"}


def _float_env(name: str, default: float) -> float:
    try:
        return float(os.environ[name])
    except (KeyError, ValueError):
        return default


@dataclass(frozen=True)
class Settings:
    """Runtime tunables. Defaults stay well inside Drive's per-user quota."""

    per_account_concurrency: int = field(
        default_factory=lambda: _int_env("MULTIDRIVE_ACCOUNT_CONCURRENCY", 4)
    )
    global_concurrency: int = field(
        default_factory=lambda: _int_env("MULTIDRIVE_GLOBAL_CONCURRENCY", 16)
    )
    # Files requested per files.list page.
    page_size: int = field(default_factory=lambda: _int_env("MULTIDRIVE_PAGE_SIZE", 100))
    # Drive refuses orderBy on fullText queries, so those are fetched up to this many
    # results per account and sorted locally by modifiedTime.
    fulltext_window: int = field(
        default_factory=lambda: _int_env("MULTIDRIVE_FULLTEXT_WINDOW", 300)
    )
    max_retries: int = field(default_factory=lambda: _int_env("MULTIDRIVE_MAX_RETRIES", 6))
    # Total seconds one request may spend sleeping between retries (429, rate limit
    # 403s, 5xx, network). Retry-After beyond the remaining budget ends the retries.
    retry_budget: float = field(
        default_factory=lambda: _float_env("MULTIDRIVE_RETRY_BUDGET", 60.0)
    )
    backoff_cap: float = field(
        default_factory=lambda: _float_env("MULTIDRIVE_BACKOFF_CAP", 32.0)
    )
    request_timeout: float = field(
        default_factory=lambda: _float_env("MULTIDRIVE_REQUEST_TIMEOUT", 60.0)
    )
    # Refresh an access token this many seconds before Google expires it.
    token_skew: int = 120
    cursor_ttl: int = field(default_factory=lambda: _int_env("MULTIDRIVE_CURSOR_TTL", 900))
    # Largest file drive_read will pull into memory to extract text.
    max_read_bytes: int = field(
        default_factory=lambda: _int_env("MULTIDRIVE_MAX_READ_BYTES", 50_000_000)
    )
    # Largest file drive_download will write to disk.
    max_download_bytes: int = field(
        default_factory=lambda: _int_env("MULTIDRIVE_MAX_DOWNLOAD_BYTES", 2_000_000_000)
    )
    # Parent folders walked when building a path in drive_get.
    path_depth: int = field(default_factory=lambda: _int_env("MULTIDRIVE_PATH_DEPTH", 25))
    # Largest local file drive_upload / drive_replace will send (one request, not resumable).
    max_upload_bytes: int = field(
        default_factory=lambda: _int_env("MULTIDRIVE_MAX_UPLOAD_BYTES", 25_000_000)
    )
    # MULTIDRIVE_WRITE=off makes every write tool refuse in this process.
    write_enabled: bool = field(default_factory=lambda: _flag_env(ENV_WRITE, True))


SETTINGS = Settings()
