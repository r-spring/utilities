"""Persistent account registry.

One record per mailbox. An OAuth record holds a refresh token, which Google keeps
valid indefinitely for published apps; that is what makes "add the account once,
never authorize again" true across process restarts and machines.
"""

from __future__ import annotations

import contextlib
import os
import time
from collections.abc import Callable, Iterator
from dataclasses import asdict, dataclass, field, fields
from pathlib import Path

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows: no advisory locks, single writer assumed
    fcntl = None  # type: ignore[assignment]

from . import config
from .crypto import SecretFile
from .errors import AccountExists, AccountNotFound

OAUTH = "oauth"
DELEGATED = "delegated"

STORE_VERSION = 1


@dataclass
class Account:
    alias: str
    email: str
    auth_type: str = OAUTH
    scopes: list[str] = field(default_factory=lambda: list(config.READONLY_SCOPES))
    # OAuth (installed-app) fields
    client_id: str | None = None
    client_secret: str | None = None
    refresh_token: str | None = None
    # Domain-wide-delegation fields
    service_account_file: str | None = None
    subject: str | None = None
    # Bookkeeping
    added_at: float = field(default_factory=time.time)
    last_refresh_at: float | None = None
    needs_reauth: bool = False
    disabled: bool = False
    note: str | None = None
    # Opt-in send tier: allow gmail_send_draft for this mailbox. Set only by the
    # human via `multigmail auth send`, never by a tool. Needs gmail.compose too.
    send_enabled: bool = False

    def public(self) -> dict:
        """Redacted view. Never leaks a token through a tool result or log line."""
        return {
            "alias": self.alias,
            "email": self.email,
            "auth": self.auth_type,
            "scopes": self.scopes,
            "added_at": int(self.added_at),
            "last_refresh_at": int(self.last_refresh_at) if self.last_refresh_at else None,
            "needs_reauth": self.needs_reauth,
            "disabled": self.disabled,
            "subject": self.subject,
            "note": self.note,
            "send_enabled": self.send_enabled,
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

        A long-running MCP server and a `multigmail auth add` in a terminal are
        two processes over one store; the stamp check means a newly connected
        mailbox joins the next search without restarting the server.
        """
        stamp = self._stat()
        if self._accounts is None or stamp != self._stamp:
            doc = self.file.read({"version": STORE_VERSION, "accounts": {}})
            # Ignore keys this version does not know, so a store written by a newer
            # version (new Account field) never breaks an older running server.
            known = {f.name for f in fields(Account)}
            self._accounts = {
                alias: Account(**{k: v for k, v in rec.items() if k in known})
                for alias, rec in doc.get("accounts", {}).items()
            }
            self._stamp = stamp
        return self._accounts

    def reload(self) -> None:
        self._accounts = None
        self._stamp = None

    def _flush(self) -> None:
        # Called under _locked(), after a fresh re-read: the in-memory map is the
        # newest state, so write it as-is rather than via _load().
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

        None/empty means "every enabled account" -- the default that makes a
        single search span all mailboxes.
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
    @contextlib.contextmanager
    def _locked(self) -> Iterator[dict[str, Account]]:
        """Serialize read-modify-write across processes.

        The MCP server records refreshes while a terminal runs `auth add`; without
        a lock each would write back its own stale snapshot and drop the other's
        change. Under the lock the store is re-read from disk, so every mutation
        applies to the newest state.
        """
        path = self.file.path
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(path.with_name(path.name + ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX)
            self.reload()
            yield self._load()
        finally:
            os.close(fd)  # closing releases the flock

    def add(self, account: Account, overwrite: bool = False) -> Account:
        return self.add_many([account], overwrite=overwrite)[0]

    def add_many(
        self,
        accounts: list[Account],
        overwrite: bool = False,
        replace_if: Callable[[Account, Account], bool] | None = None,
    ) -> list[Account]:
        """Add a batch atomically: every record is validated before any is written.

        `overwrite` replaces any same-alias record; `replace_if(existing, new)`
        decides per record instead. Neither permits a second alias on a mailbox
        that is already connected: two aliases over one inbox is never a valid
        state, whatever the flags.
        """
        with self._locked() as current:
            seen_alias: set[str] = set()
            seen_email: dict[str, str] = {}
            for account in accounts:
                if account.alias in seen_alias:
                    raise AccountExists(f"alias {account.alias!r} appears twice in this batch")
                seen_alias.add(account.alias)
                existing = current.get(account.alias)
                if existing is not None:
                    allowed = replace_if(existing, account) if replace_if else overwrite
                    if not allowed:
                        raise AccountExists(
                            f"alias {account.alias!r} already exists; "
                            "pass --reauth/overwrite to replace"
                        )
                if not account.email:
                    continue
                key = account.email.casefold()
                if key in seen_email:
                    raise AccountExists(
                        f"{account.email} appears twice in this batch "
                        f"({seen_email[key]!r} and {account.alias!r})"
                    )
                seen_email[key] = account.alias
                # Google shows the account chooser but does not stop you picking an
                # inbox that is already connected; refuse the duplicate here.
                clash = next(
                    (
                        a
                        for a in current.values()
                        if a.alias != account.alias
                        and a.email
                        and a.email.casefold() == key
                    ),
                    None,
                )
                if clash is not None:
                    raise AccountExists(
                        f"{account.email} is already connected as {clash.alias!r}. "
                        f"To connect a different mailbox, pick it in the Google account "
                        f"chooser; to re-authorize this one, run "
                        f"'auth add --alias {clash.alias} --reauth'."
                    )
            for account in accounts:
                current[account.alias] = account
            self._flush()
        return accounts

    def update(self, alias: str, **fields) -> Account:
        with self._locked():
            acc = self.get(alias)
            for key, value in fields.items():
                if not hasattr(acc, key):
                    raise AttributeError(f"Account has no field {key!r}")
                setattr(acc, key, value)
            self._flush()
        return acc

    def remove(self, alias: str) -> Account:
        with self._locked() as current:
            acc = self.get(alias)
            del current[alias]
            self._flush()
        return acc
