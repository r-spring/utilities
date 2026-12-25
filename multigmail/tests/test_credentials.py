"""The 'never reauthorize' guarantees, stated as tests."""

from __future__ import annotations

import asyncio
import time

import httpx
import pytest

from conftest import make_account
from multigmail.credentials import CachedToken, CredentialManager
from multigmail.crypto import SecretFile
from multigmail.errors import ReauthRequired
from multigmail.http import HttpClient
from multigmail.store import AccountStore


def creds_for(google, store, aliases, persist_cache=False, cache_file=None):
    for alias in aliases:
        store.add(make_account(alias), overwrite=True)
    http = HttpClient(httpx.AsyncClient(transport=google.transport()), max_retries=2)
    return CredentialManager(store, http, cache_file=cache_file, persist_cache=persist_cache)


async def test_access_token_is_cached_between_calls(google, store):
    creds = creds_for(google, store, ["work"])
    first = await creds.access_token("work")
    second = await creds.access_token("work")
    assert first == second
    assert google.token_calls == ["work"], "a cached token must not hit the token endpoint"


async def test_reauthorized_alias_does_not_use_previous_cached_token(google, store):
    creds = creds_for(google, store, ["work"], persist_cache=True)
    first = await creds.access_token("work")
    AccountStore().update("work", refresh_token="rt-reconnected")
    second = await creds.access_token("work")
    assert second != first
    assert google.token_calls == ["work", "reconnected"]
    revived = CredentialManager(
        AccountStore(), HttpClient(httpx.AsyncClient(transport=google.transport()))
    )
    assert await revived.access_token("work") == second
    assert len(google.token_calls) == 2


async def test_concurrent_calls_coalesce_into_one_refresh(google, store):
    creds = creds_for(google, store, ["work"])
    tokens = await asyncio.gather(*(creds.access_token("work") for _ in range(20)))
    assert len(set(tokens)) == 1
    assert google.token_calls == ["work"], "fan-out must not stampede the token endpoint"


async def test_expiring_token_is_refreshed_silently(google, store):
    google.expire_after["work"] = 60  # inside the refresh skew, so always stale
    creds = creds_for(google, store, ["work"])
    first = await creds.access_token("work")
    second = await creds.access_token("work")
    assert first != second
    assert google.token_calls == ["work", "work"]


async def test_token_survives_process_restart_via_encrypted_cache(google, store, home):
    from multigmail import config

    cache = SecretFile(config.token_cache_path())
    creds = creds_for(google, store, ["work"], persist_cache=True, cache_file=cache)
    token = await creds.access_token("work")
    assert config.token_cache_path().exists()
    assert token.encode() not in config.token_cache_path().read_bytes()

    # A fresh process: same store, same cache file, no new token request.
    google.token_calls.clear()
    revived = CredentialManager(
        AccountStore(),
        HttpClient(httpx.AsyncClient(transport=google.transport())),
        cache_file=SecretFile(config.token_cache_path()),
        persist_cache=True,
    )
    assert await revived.access_token("work") == token
    assert google.token_calls == []


async def test_revoked_grant_raises_reauth_and_flags_only_that_account(google, store):
    creds = creds_for(google, store, ["work", "personal"])
    google.dead_grants.add("work")

    with pytest.raises(ReauthRequired) as excinfo:
        await creds.access_token("work")
    assert excinfo.value.alias == "work"
    assert "multigmail auth add" in excinfo.value.as_dict()["remedy"]

    assert store.get("work").needs_reauth is True
    assert store.get("personal").needs_reauth is False
    assert await creds.access_token("personal")  # unaffected mailbox still works


async def test_recovering_a_grant_clears_the_reauth_flag(google, store):
    creds = creds_for(google, store, ["work"])
    google.dead_grants.add("work")
    with pytest.raises(ReauthRequired):
        await creds.access_token("work")

    google.dead_grants.clear()
    await creds.access_token("work")
    assert store.get("work").needs_reauth is False
    assert store.get("work").last_refresh_at is not None


async def test_check_reports_instead_of_raising(google, store):
    creds = creds_for(google, store, ["work"])
    google.dead_grants.add("work")
    result = await creds.check("work")
    assert result == {
        "alias": "work",
        "ok": False,
        "code": "reauth_required",
        "message": result["message"],
        "remedy": "multigmail auth add --alias work --reauth",
    }


async def test_rotated_refresh_token_is_persisted(google, store, monkeypatch):
    creds = creds_for(google, store, ["work"])

    async def rotating(client, cid, secret, refresh, alias=None):
        from multigmail.oauth import TokenResponse

        return TokenResponse("at-new", time.time() + 3600, refresh_token="rt-rotated")

    monkeypatch.setattr("multigmail.credentials.refresh_access_token", rotating)
    await creds.access_token("work")
    assert AccountStore().get("work").refresh_token == "rt-rotated"


def test_cached_token_freshness_respects_skew():
    assert CachedToken("t", time.time() + 3600).fresh() is True
    assert CachedToken("t", time.time() + 30).fresh() is False
    assert CachedToken("", time.time() + 3600).fresh() is False


async def test_expired_disk_cache_entries_are_discarded(google, store, home):
    from multigmail import config

    cache = SecretFile(config.token_cache_path())
    cache.write({"work": {"access_token": "stale", "expires_at": time.time() - 10}})
    creds = creds_for(google, store, ["work"], persist_cache=True, cache_file=cache)
    assert await creds.access_token("work") != "stale"


async def test_reauthorized_alias_never_reuses_the_old_mailboxs_token(google, store, home):
    """A cached token belongs to a grant, not an alias.

    `auth add --alias work --reauth` (or remove + re-add) gives `work` a new
    refresh token. A still-fresh access token from the old grant would keep
    reading the old mailbox for up to an hour, in this process or another.
    """
    creds = creds_for(google, store, ["work"], persist_cache=True)
    old = await creds.access_token("work")

    replacement = make_account("work")
    replacement.refresh_token = "rt-other"
    store.add(replacement, overwrite=True)

    fresh = await creds.access_token("work")
    assert fresh != old and fresh.startswith("at-other-")

    # The same holds for a second process reading the on-disk cache.
    store.add(make_account("work"), overwrite=True)
    restarted = creds_for(google, AccountStore(), [], persist_cache=True)
    assert (await restarted.access_token("work")).startswith("at-work-")


async def test_401_storm_refreshes_once(google, store):
    creds = creds_for(google, store, ["work"])
    rejected = await creds.access_token("work")
    google.token_calls.clear()

    replay = await asyncio.gather(
        *(creds.access_token("work", rejected=rejected) for _ in range(8))
    )
    assert len(set(replay)) == 1 and replay[0] != rejected
    assert google.token_calls == ["work"], "eight 401s on one token need one refresh"


async def test_force_still_mints_unconditionally(google, store):
    creds = creds_for(google, store, ["work"])
    first = await creds.access_token("work")
    assert await creds.access_token("work", force=True) != first
