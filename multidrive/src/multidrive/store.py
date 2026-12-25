"""Persistent account registry.

One record per Google account. Each holds its own refresh token and OAuth client,
so connecting another account never touches the grants already stored.
"""

from __future__ import annotations

import time
from dataclasses import asdict, dataclass, field
from pathlib import Path

from . import config
from .crypto import SecretFile
from .errors import AccountExists, AccountNotFound, ConfigError
from .scopes import can_write, validate_scopes

OAUTH = "oauth"
DELEGATED = "delegated"

STORE_VERSION = 1


@dataclass
class Account:
    alias: str
    email: str
    auth_type: str = OAUTH
    scopes: list[str] = field(default_factory=lambda: list(config.SCOPES))
    client_id: str | None = None
    client_secret: str | None = None
    refresh_token: str | None = None
    added_at: float = field(default_factory=time.time)
    last_refresh_at: float | None = None
    needs_reauth: bool = False
    disabled: bool = False
    note: str | None = None
    # Domain-wide delegation (auth_type == DELEGATED): key file path + impersonated user
    service_account_file: str | None = None
    subject: str | None = None

    def public(self) -> dict:
        """Redacted view. Never leaks a token or client secret through a result or log."""
        return {
            "alias": self.alias,
            "email": self.email,
            "auth": self.auth_type,
            "scopes": self.scopes,
            # Derived from `scopes`, never stored: True only for an OAuth account whose
            # holder granted the write tier.
            "write": self.auth_type == OAUTH and can_write(self.scopes),
            "added_at": int(self.added_at),
            "last_refresh_at": int(self.last_refresh_at) if self.last_refresh_at else None,
            "needs_reauth": self.needs_reauth,
            "disabled": self.disabled,
            "note": self.note,
        }


class AccountStore:
    def __init__(self, path: Path | None = None, key: bytes | None = None):
        self.file = SecretFile(path or config.store_path(), key)
        self._accounts: dict[str, Account] | None = None
        self._stamp: tuple[int, int, int] | None = None

    # -- loading -------------------------------------------------------------
    def _stat(self) -> tuple[int, int, int] | None:
        try:
            info = self.file.path.stat()
        except FileNotFoundError:
            return None
        # The time alone misses two writes inside one clock tick. Each write replaces
        # the file, so its id and size settle it.
        return info.st_mtime_ns, info.st_size, info.st_ino

    def _load(self) -> dict[str, Account]:
        """Return the account map, re-reading if another process changed the file.

        A long-running MCP server and a `multidrive auth add` in a terminal are two
        processes over one store; the stamp check means a newly connected account
        joins the next search without restarting the server.
        """
        stamp = self._stat()
        if self._accounts is None or stamp != self._stamp:
            doc = self.file.read({"version": STORE_VERSION, "accounts": {}})
            self._accounts = {
                alias: Account(**rec) for alias, rec in doc.get("accounts", {}).items()
            }
            self._stamp = stamp
        return self._accounts

    def reload(self) -> None:
        self._accounts = None
        self._stamp = None

    def _flush(self) -> None:
        accounts = self._accounts if self._accounts is not None else self._load()
        self.file.write(
            {
                "version": STORE_VERSION,
                "accounts": {alias: asdict(acc) for alias, acc in accounts.items()},
            }
        )
        self._stamp = self._stat()

    # -- queries -------------------------------------------------------------
    def list(self, include_disabled: bool = True) -> list[Account]:
        accounts = sorted(self._load().values(), key=lambda a: a.alias)
        return accounts if include_disabled else [a for a in accounts if not a.disabled]

    def aliases(self, include_disabled: bool = False) -> list[str]:
        return [a.alias for a in self.list(include_disabled)]

    def get(self, alias: str) -> Account:
        try:
            return self._load()[alias]
        except KeyError:
            known = ", ".join(self._load()) or "<none>"
            raise AccountNotFound(f"no account {alias!r}; known aliases: {known}") from None

    def resolve(self, aliases: list[str] | None) -> list[Account]:
        """Map a caller-supplied selection to accounts.

        None/empty means every enabled account, so one search spans all Drives.
        An email address works wherever an alias does.
        """
        if not aliases:
            return [a for a in self.list() if not a.disabled]
        out: list[Account] = []
        for item in aliases:
            try:
                out.append(self.get(item))
            except AccountNotFound:
                match = [a for a in self.list() if a.email.lower() == item.lower()]
                if not match:
                    raise
                out.append(match[0])
        return out

    # -- mutations -----------------------------------------------------------
    def add(
        self, account: Account, overwrite: bool = False, allow_write: bool = False
    ) -> Account:
        # Read only at rest unless the caller opts in. The write tier is stored only
        # for an OAuth account, and only `auth add --write` passes allow_write=True.
        if allow_write and account.auth_type != OAUTH:
            raise ConfigError("only an OAuth account can hold the write tier")
        account.scopes = validate_scopes(account.scopes, allow_write=allow_write)
        accounts = self._load()
        if account.alias in accounts and not overwrite:
            raise AccountExists(
                f"alias {account.alias!r} already exists; pass --reauth to replace it"
            )
        accounts[account.alias] = account
        self._flush()
        return account

    def update(self, alias: str, **fields) -> Account:
        acc = self.get(alias)
        for key, value in fields.items():
            if not hasattr(acc, key):
                raise AttributeError(f"Account has no field {key!r}")
            if key == "scopes":
                value = validate_scopes(value)
            setattr(acc, key, value)
        self._flush()
        return acc

    def remove(self, alias: str) -> Account:
        acc = self.get(alias)
        del self._load()[alias]
        self._flush()
        return acc
