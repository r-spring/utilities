"""Scope policy: drive.readonly by default; full drive only for an opted in account.

Two tiers exist and nothing else is ever accepted:

* read only (`drive.readonly`), the default for every account;
* write (`drive`), which an account holder grants on purpose with
  `multidrive auth add --write`. Callers must pass `allow_write=True` to accept it,
  so every code path that does not opt in still refuses a write scope.
"""

from __future__ import annotations

from collections.abc import Iterable

from . import config
from .errors import ConfigError


def _split(raw: str | Iterable[str] | None) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        raw = raw.replace(",", " ").split()
    return [s.strip() for s in raw if s and s.strip()]


def validate_scopes(raw: str | Iterable[str] | None, allow_write: bool = False) -> list[str]:
    """Return the canonical scope list, or raise if anything outside the tier appears.

    Identity scopes Google may echo back (openid, email, profile and their userinfo
    URLs) are dropped. With `allow_write=False` (the default) anything beyond
    `drive.readonly` is refused, including the full `drive` scope. With
    `allow_write=True` the full `drive` scope is also accepted and wins. `drive.file`,
    `drive.metadata`, `drive.appdata` and every non Drive scope are refused in both.
    """
    scopes = [s for s in _split(raw) if s not in config.IGNORABLE_SCOPES]
    allowed = config.WRITE_ALLOWED_SCOPES if allow_write else config.ALLOWED_SCOPES
    extra = sorted(set(scopes) - allowed)
    if extra:
        accepts = (
            f"{config.DRIVE_READONLY_SCOPE} or {config.DRIVE_WRITE_SCOPE}"
            if allow_write
            else config.DRIVE_READONLY_SCOPE
        )
        tier = "this account's write tier accepts only" if allow_write else (
            "multidrive is read only and accepts only"
        )
        raise ConfigError(f"{tier} {accepts}; refused: {', '.join(extra)}")
    if allow_write and config.DRIVE_WRITE_SCOPE in scopes:
        return list(config.WRITE_SCOPES)
    if config.DRIVE_READONLY_SCOPE not in scopes:
        raise ConfigError(f"the {config.DRIVE_READONLY_SCOPE} scope is required")
    return list(config.SCOPES)


def can_write(raw: str | Iterable[str] | None) -> bool:
    """True when the stored scopes are the write tier."""
    return config.DRIVE_WRITE_SCOPE in _split(raw)
