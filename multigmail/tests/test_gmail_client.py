"""Per-account client behaviour, chiefly the silent recovery from a 401."""

from __future__ import annotations

import httpx
import pytest

from conftest import FakeMessage, make_account
from multigmail.credentials import CredentialManager
from multigmail.errors import ApiError
from multigmail.gmail import GmailClient
from multigmail.http import HttpClient


def client_for(google, store, alias="work"):
    store.add(make_account(alias), overwrite=True)
    http = HttpClient(httpx.AsyncClient(transport=google.transport()), max_retries=1)
    return GmailClient(alias, CredentialManager(store, http, persist_cache=False), http)


async def test_expired_token_mid_flight_is_replayed_not_reported(google, store):
    google.add_mailbox("work", [FakeMessage("m1", 1000)])
    client = client_for(google, store)
    google.force_status["work"] = [401]  # first Gmail call is rejected

    message = await client.get_message("m1")
    assert message["id"] == "m1"
    assert google.token_calls == ["work", "work"], "one forced refresh, then a replay"


async def test_replay_happens_at_most_once(google, store):
    google.add_mailbox("work", [FakeMessage("m1", 1000)])
    client = client_for(google, store)
    google.force_status["work"] = [401, 401]

    with pytest.raises(ApiError) as exc:
        await client.get_message("m1")
    assert exc.value.status == 401


async def test_metadata_format_requests_only_the_headers_we_render(google, store):
    google.add_mailbox("work", [FakeMessage("m1", 1000)])
    http_calls: list[httpx.Request] = []

    def spy(request: httpx.Request) -> httpx.Response:
        http_calls.append(request)
        return google.handler(request)

    store.add(make_account("work"), overwrite=True)
    http = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(spy)))
    client = GmailClient("work", CredentialManager(store, http, persist_cache=False), http)

    await client.get_message("m1", fmt="metadata")
    params = http_calls[-1].url.params
    assert params.get("format") == "metadata"
    assert "Subject" in http_calls[-1].url.query.decode()


async def test_list_passes_query_labels_and_paging(google, store):
    google.add_mailbox("work", [FakeMessage("m1", 1000)])
    seen: list[str] = []

    def spy(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return google.handler(request)

    store.add(make_account("work"), overwrite=True)
    http = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(spy)))
    client = GmailClient("work", CredentialManager(store, http, persist_cache=False), http)

    await client.list_messages(
        query="is:unread", page_token="5", label_ids=["INBOX"], include_spam_trash=True
    )
    url = seen[-1]
    assert "q=is%3Aunread" in url and "pageToken=5" in url
    assert "labelIds=INBOX" in url and "includeSpamTrash=true" in url


async def test_profile_and_labels(google, store):
    google.add_mailbox("work", [FakeMessage("m1", 1000)])
    client = client_for(google, store)
    assert (await client.profile())["emailAddress"] == "work@example.com"
    assert (await client.labels())[0]["id"] == "INBOX"
