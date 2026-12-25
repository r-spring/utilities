"""The 'never reauthorize' guarantees, stated as tests."""

from __future__ import annotations

import asyncio
import time

import httpx
import pytest

from conftest import make_account
from multidrive import config
from multidrive.credentials import CachedToken, CredentialManager
from multidrive.crypto import SecretFile
from multidrive.errors import ReauthRequired
from multidrive.http import HttpClient
from multidrive.store import AccountStore


def creds_for(google, store, aliases, persist_cache=False, cache_file=None):
    for alias in aliases:
        store.add(make_account(alias), overwrite=True)
    http = HttpClient(httpx.AsyncClient(transport=google.transport()), max_retries=2)
    return CredentialManager(store, http, cache_file=cache_file, persist_cache=persist_cache)


async def test_access_token_is_cached_between_calls(google, store):
    creds = creds_for(google, store, ["work"])
    assert await creds.access_token("work") == await creds.access_token("work")
    assert google.token_calls == ["work"]


async def test_concurrent_calls_coalesce_into_one_refresh(google, store):
    creds = creds_for(google, store, ["work"])
    tokens = await asyncio.gather(*(creds.access_token("work") for _ in range(20)))
    assert len(set(tokens)) == 1
    assert google.token_calls == ["work"]


async def test_token_survives_process_restart_via_encrypted_cache(google, store, home):
    cache = SecretFile(config.token_cache_path())
    creds = creds_for(google, store, ["work"], persist_cache=True, cache_file=cache)
    token = await creds.access_token("work")
    assert token.encode() not in config.token_cache_path().read_bytes()

    google.token_calls.clear()
    revived = CredentialManager(
        AccountStore(),
        HttpClient(httpx.AsyncClient(transport=google.transport())),
        cache_file=SecretFile(config.token_cache_path()),
        persist_cache=True,
    )
    assert await revived.access_token("work") == token
    assert google.token_calls == []


async def test_reauthorized_alias_does_not_use_previous_cached_token(google, store):
    creds = creds_for(google, store, ["work"], persist_cache=True)
    first = await creds.access_token("work")
    AccountStore().update("work", refresh_token="rt-reconnected")
    assert await creds.access_token("work") != first


async def test_revoked_grant_raises_reauth_and_flags_only_that_account(google, store):
    creds = creds_for(google, store, ["work", "personal"])
    google.dead_grants.add("work")
    with pytest.raises(ReauthRequired) as excinfo:
        await creds.access_token("work")
    assert "multidrive auth add --alias work --reauth" == excinfo.value.as_dict()["remedy"]
    assert store.get("work").needs_reauth is True
    assert store.get("personal").needs_reauth is False
    assert await creds.access_token("personal")


async def test_recovering_a_grant_clears_the_reauth_flag(google, store):
    creds = creds_for(google, store, ["work"])
    google.dead_grants.add("work")
    with pytest.raises(ReauthRequired):
        await creds.access_token("work")
    google.dead_grants.clear()
    await creds.access_token("work")
    assert store.get("work").needs_reauth is False


async def test_identity_scopes_in_a_refresh_response_are_accepted(google, store):
    google.token_scope["work"] = f"openid email {config.DRIVE_READONLY_SCOPE}"
    creds = creds_for(google, store, ["work"])
    assert await creds.access_token("work")


async def test_check_reports_instead_of_raising(google, store):
    creds = creds_for(google, store, ["work"])
    google.dead_grants.add("work")
    result = await creds.check("work")
    assert result["ok"] is False and result["code"] == "reauth_required"


def test_cached_token_freshness_respects_skew():
    assert CachedToken("t", time.time() + 3600).fresh() is True
    assert CachedToken("t", time.time() + 30).fresh() is False
    assert CachedToken("", time.time() + 3600).fresh() is False


async def test_rotated_refresh_token_is_persisted(google, store, monkeypatch):
    creds = creds_for(google, store, ["work"])

    async def rotating(client, cid, secret, refresh, alias=None):
        from multidrive.oauth import TokenResponse

        return TokenResponse("at-new", time.time() + 3600, refresh_token="rt-rotated")

    monkeypatch.setattr("multidrive.credentials.refresh_access_token", rotating)
    await creds.access_token("work")
    assert AccountStore().get("work").refresh_token == "rt-rotated"
