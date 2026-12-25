"""Access-token lifecycle.

The connector never asks a human for anything at request time. It holds a refresh
token (or a delegated service account), mints access tokens as needed, caches them
in memory and encrypted on disk, and coalesces concurrent refreshes so a fan-out
search across ten mailboxes performs at most one refresh per mailbox.
"""

from __future__ import annotations

import asyncio
import hashlib
import time
from dataclasses import dataclass

from .config import SETTINGS, token_cache_path
from .crypto import SecretFile
from .errors import ReauthRequired
from .http import HttpClient
from .oauth import (
    delegated_access_token,
    load_service_account,
    refresh_access_token,
)
from .store import DELEGATED, Account, AccountStore


def fingerprint(account: Account) -> str:
    """Identity of the grant an access token was minted from.

    A cached token is only reused while this matches. Re-authorizing an alias
    (new refresh token) or re-pointing it (new subject) changes the fingerprint,
    so the alias can never keep reading the previous mailbox on a leftover token.
    """
    if account.auth_type == DELEGATED:
        grant = f"{account.service_account_file}|{account.subject or account.email}"
    else:
        grant = f"{account.client_id}|{account.refresh_token}"
    material = f"{account.auth_type}|{grant}|{','.join(sorted(account.scopes))}"
    return hashlib.sha256(material.encode()).hexdigest()[:32]


def purge_cached_token(alias: str) -> None:
    """Drop an alias's access token from the on-disk cache (used by `auth remove`)."""
    cache = SecretFile(token_cache_path())
    doc = cache.read({})
    if doc.pop(alias, None) is not None:
        cache.write(doc)


@dataclass
class CachedToken:
    access_token: str
    expires_at: float
    fp: str = ""

    def fresh(self, skew: int = SETTINGS.token_skew) -> bool:
        return bool(self.access_token) and time.time() < self.expires_at - skew


class CredentialManager:
    def __init__(
        self,
        store: AccountStore,
        http: HttpClient,
        cache_file: SecretFile | None = None,
        persist_cache: bool = True,
    ):
        self.store = store
        self.http = http
        self._mem: dict[str, CachedToken] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._sa_cache: dict[str, dict] = {}
        self._persist = persist_cache
        self._cache_file = cache_file or SecretFile(token_cache_path())
        if persist_cache:
            self._load_cache()

    # -- disk cache ----------------------------------------------------------
    def _load_cache(self) -> None:
        try:
            doc = self._cache_file.read({})
        except Exception:
            return
        for alias, rec in doc.items():
            token = CachedToken(
                rec.get("access_token", ""), rec.get("expires_at", 0), rec.get("fp", "")
            )
            if token.fresh():
                self._mem[alias] = token

    def _save_cache(self) -> None:
        if not self._persist:
            return
        try:
            self._cache_file.write(
                {
                    alias: {"access_token": t.access_token, "expires_at": t.expires_at, "fp": t.fp}
                    for alias, t in self._mem.items()
                    if t.fresh(skew=0)
                }
            )
        except Exception:
            pass

    # -- tokens --------------------------------------------------------------
    def _lock(self, alias: str) -> asyncio.Lock:
        return self._locks.setdefault(alias, asyncio.Lock())

    def invalidate(self, alias: str) -> None:
        self._mem.pop(alias, None)
        self._save_cache()

    @staticmethod
    def _usable(cached: CachedToken | None, fp: str, force: bool, rejected: str | None) -> bool:
        if cached is None or cached.fp != fp or not cached.fresh():
            return False
        if rejected is not None:
            # Replaying a 401: any token other than the one Google just refused was
            # minted by a coroutine that got here first -- use it, don't re-mint.
            return cached.access_token != rejected
        return not force

    async def access_token(
        self, alias: str, force: bool = False, rejected: str | None = None
    ) -> str:
        """Return a live access token for `alias`, minting one only when needed.

        `rejected` is the token a request just got a 401 for. Every coroutine that
        hit that 401 passes the same value, so only the first refreshes; the rest
        reuse its result instead of each minting (and rewriting the stores) in turn.
        """
        fp = fingerprint(self.store.get(alias))
        if self._usable(self._mem.get(alias), fp, force, rejected):
            return self._mem[alias].access_token

        async with self._lock(alias):
            # Another coroutine may have refreshed while we waited.
            account = self.store.get(alias)
            fp = fingerprint(account)
            if self._usable(self._mem.get(alias), fp, force, rejected):
                return self._mem[alias].access_token

            token = await self._mint(account)
            updates: dict = {"last_refresh_at": time.time()}
            if account.needs_reauth:
                updates["needs_reauth"] = False
            if token.refresh_token and token.refresh_token != account.refresh_token:
                updates["refresh_token"] = token.refresh_token
            account = self.store.update(alias, **updates)
            # Fingerprint after the update: a rotated refresh token is the new grant.
            self._mem[alias] = CachedToken(
                token.access_token, token.expires_at, fingerprint(account)
            )
            self._save_cache()
            return token.access_token

    async def _mint(self, account: Account):
        if account.auth_type == DELEGATED:
            info = self._service_account_info(account)
            return await delegated_access_token(
                self.http.raw, info, account.scopes, account.subject or account.email, account.alias
            )
        if not account.refresh_token:
            raise ReauthRequired(account.alias, "no refresh token stored")
        try:
            return await refresh_access_token(
                self.http.raw,
                account.client_id,
                account.client_secret,
                account.refresh_token,
                account.alias,
            )
        except ReauthRequired:
            # Flag only this mailbox; the others keep serving.
            self.store.update(account.alias, needs_reauth=True)
            raise

    def _service_account_info(self, account: Account) -> dict:
        path = account.service_account_file
        if path not in self._sa_cache:
            self._sa_cache[path] = load_service_account(path)
        return self._sa_cache[path]

    async def check(self, alias: str) -> dict:
        """Probe one account without raising. Used by health/status surfaces."""
        try:
            await self.access_token(alias)
            return {"alias": alias, "ok": True}
        except ReauthRequired as exc:
            return {"alias": alias, "ok": False, **exc.as_dict()}
        except Exception as exc:
            return {"alias": alias, "ok": False, "code": "auth_error", "message": str(exc)}
