"""Access-token lifecycle.

The connector never asks a human for anything at request time. It holds a refresh
token per account, mints access tokens as needed, caches them in memory and
encrypted on disk, and coalesces concurrent refreshes so a fan-out search across
several Drives performs at most one refresh per account.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
from dataclasses import dataclass

from .config import SETTINGS, token_cache_path
from .crypto import SecretFile
from .errors import AuthError, ConfigError, ReauthRequired
from .http import HttpClient
from .oauth import delegated_access_token, load_service_account, refresh_access_token
from .scopes import can_write, validate_scopes
from .store import DELEGATED, OAUTH, Account, AccountStore


@dataclass
class CachedToken:
    access_token: str
    expires_at: float
    binding: str = ""

    def fresh(self, skew: int = SETTINGS.token_skew) -> bool:
        return bool(self.access_token) and time.time() < self.expires_at - skew


def _binding(account: Account) -> str:
    fields = [account.email, account.auth_type, account.client_id, account.client_secret,
              account.refresh_token, account.scopes, account.service_account_file,
              account.subject]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()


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
            token = CachedToken(rec.get("access_token", ""), rec.get("expires_at", 0),
                                rec.get("binding", ""))
            if token.fresh():
                self._mem[alias] = token

    def _save_cache(self) -> None:
        if not self._persist:
            return
        try:
            self._cache_file.write(
                {
                    alias: {"access_token": t.access_token, "expires_at": t.expires_at,
                            "binding": t.binding}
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

    async def access_token(self, alias: str, force: bool = False) -> str:
        account = self.store.get(alias)
        cached = self._mem.get(alias)
        if cached and cached.fresh() and cached.binding == _binding(account) and not force:
            return cached.access_token

        async with self._lock(alias):
            cached = self._mem.get(alias)
            account = self.store.get(alias)
            if cached and cached.fresh() and cached.binding == _binding(account) and not force:
                return cached.access_token

            token = await self._mint(account)
            updates: dict = {"last_refresh_at": time.time()}
            if account.needs_reauth:
                updates["needs_reauth"] = False
            if token.refresh_token and token.refresh_token != account.refresh_token:
                updates["refresh_token"] = token.refresh_token
            updated = self.store.update(alias, **updates)
            self._mem[alias] = CachedToken(token.access_token, token.expires_at, _binding(updated))
            self._save_cache()
            return token.access_token

    async def _mint(self, account: Account):
        if account.auth_type == DELEGATED:
            if not account.service_account_file:
                raise ConfigError(f"delegated account {account.alias!r} has no key file")
            info = load_service_account(account.service_account_file)
            token = await delegated_access_token(
                self.http.raw, info, account.scopes, account.subject or account.email,
                account.alias,
            )
        elif not account.refresh_token:
            raise ReauthRequired(account.alias, "no refresh token stored")
        else:
            token = await self._refresh(account)
        if token.scope:
            # A grant may never be wider than the tier stored for the account.
            writable = account.auth_type == OAUTH and can_write(account.scopes)
            try:
                validate_scopes(token.scope, allow_write=writable)
            except ConfigError as exc:
                tier = "its Drive write tier" if writable else "drive.readonly"
                raise AuthError(
                    f"account {account.alias!r} holds a grant wider than {tier}; "
                    f"refusing to use it ({exc})."
                ) from None
        return token

    async def _refresh(self, account: Account):
        try:
            return await refresh_access_token(
                self.http.raw,
                account.client_id,
                account.client_secret,
                account.refresh_token,
                account.alias,
            )
        except ReauthRequired:
            # Flag only this account; the others keep serving.
            self.store.update(account.alias, needs_reauth=True)
            raise

    async def check(self, alias: str) -> dict:
        """Probe one account without raising. Used by health/status surfaces."""
        try:
            await self.access_token(alias)
            return {"alias": alias, "ok": True}
        except ReauthRequired as exc:
            return {"alias": alias, "ok": False, **exc.as_dict()}
        except Exception as exc:
            return {"alias": alias, "ok": False, "code": "auth_error", "message": str(exc)}
