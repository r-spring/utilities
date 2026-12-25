"""Workspace domain-wide delegation: mailboxes that never prompt anyone."""

from __future__ import annotations

import httpx
import pytest

from conftest import FakeMessage
from multigmail.aggregator import MultiGmail
from multigmail.credentials import CredentialManager
from multigmail.cursors import CursorStore
from multigmail.http import HttpClient
from multigmail.store import DELEGATED, Account

DAY = 86_400_000


@pytest.fixture
def delegated(google, store, tmp_path):
    from test_oauth import _service_account

    _, sa_path, _ = _service_account(tmp_path)
    store.add(
        Account(
            alias="delegated",
            email="ann@corp.com",
            auth_type=DELEGATED,
            service_account_file=str(sa_path),
            subject="ann@corp.com",
        ),
        overwrite=True,
    )
    http = HttpClient(httpx.AsyncClient(transport=google.transport()))
    creds = CredentialManager(store, http, persist_cache=False)
    return MultiGmail(store, creds, http, CursorStore())


async def test_delegated_mailbox_searches_with_no_stored_refresh_token(google, delegated, store):
    google.add_mailbox("delegated", [FakeMessage("m1", DAY, subject="board deck")])

    assert store.get("delegated").refresh_token is None
    result = await delegated.search(limit=5)
    assert [row["uid"] for row in result["results"]] == ["delegated:m1"]
    assert google.token_calls == ["delegated"], "one JWT exchange, no user interaction"


async def test_delegated_token_is_cached_like_any_other(google, delegated):
    google.add_mailbox("delegated", [FakeMessage("m1", DAY)])
    await delegated.search(limit=1)
    await delegated.search(limit=1)
    assert google.token_calls == ["delegated"]


async def test_service_account_key_is_read_once_and_reused(google, delegated, tmp_path):
    google.add_mailbox("delegated", [FakeMessage("m1", DAY)])
    await delegated.creds.access_token("delegated")
    path = delegated.store.get("delegated").service_account_file

    # Deleting the key file must not break an already-loaded account mid-session.
    import os

    os.remove(path)
    delegated.creds._mem.clear()
    assert await delegated.creds.access_token("delegated")


async def test_mixed_fleet_merges_oauth_and_delegated_mailboxes(google, delegated, store):
    from conftest import make_account

    store.add(make_account("work"), overwrite=True)
    google.add_mailbox("delegated", [FakeMessage("d1", 5 * DAY)])
    google.add_mailbox("work", [FakeMessage("w1", 6 * DAY)])

    result = await delegated.search(limit=10)
    assert [row["uid"] for row in result["results"]] == ["work:w1", "delegated:d1"]
