"""Manage tier (labels + filters) through the MCP tools, against the fake Gmail backend."""

from __future__ import annotations

import httpx
import pytest

from conftest import FakeMessage, make_account
from multigmail import server
from multigmail.aggregator import MultiGmail
from multigmail.credentials import CredentialManager
from multigmail.cursors import CursorStore
from multigmail.http import HttpClient

DAY = 86_400_000


@pytest.fixture
def wired(google, store, monkeypatch):
    """`manage` lists aliases connected with the manage tier; the rest are drafts-only."""

    def attach(aliases: list[str], manage: tuple[str, ...] = ()) -> MultiGmail:
        for alias in aliases:
            google.add_mailbox(alias, [FakeMessage(f"{alias}1", DAY)])
            store.add(
                make_account(alias, drafts=True, manage=alias in manage), overwrite=True
            )
        http = HttpClient(httpx.AsyncClient(transport=google.transport()))
        multi = MultiGmail(
            store, CredentialManager(store, http, persist_cache=False), http, CursorStore()
        )
        runtime = server.Runtime()
        runtime.multi = multi
        runtime.http = http
        monkeypatch.setattr(server, "RUNTIME", runtime)
        return multi

    return attach


async def test_every_manage_tool_reports_manage_not_enabled(google, wired):
    wired(["work"])  # drafts, but no manage tier
    calls = [
        server.gmail_create_label(account="work", name="x"),
        server.gmail_modify_labels(uids=["work:work1"], remove=["INBOX"]),
        server.gmail_list_filters(account="work"),
        server.gmail_create_filter(account="work", criteria={"from": "a"},
                                   action={"addLabels": ["STARRED"]}),
        server.gmail_delete_filter(account="work", filter_id="f1"),
    ]
    for call in calls:
        result = await call
        assert result["ok"] is False and result["code"] == "manage_not_enabled"
        assert (
            "multigmail auth add --alias work --email work@example.com --reauth --manage"
            in result["message"]
        )
    assert google.requests == []  # refused before touching Google


async def test_modify_refuses_any_alias_without_manage_and_writes_nothing(google, wired):
    wired(["work", "home"], manage=("work",))
    result = await server.gmail_modify_labels(
        uids=["work:work1", "home:home1"], remove=["UNREAD"]
    )
    assert result["code"] == "manage_not_enabled" and "'home'" in result["message"]
    assert google.writes == []


@pytest.mark.parametrize("label", ["TRASH", "SPAM", "trash", " Spam "])
async def test_modify_refuses_adding_trash_or_spam(google, wired, label):
    wired(["work"], manage=("work",))
    result = await server.gmail_modify_labels(uids=["work:work1"], add=["STARRED", label])
    assert result["ok"] is False and result["code"] == "forbidden_operation"
    assert google.writes == [] and google.requests == []


async def test_modify_batches_messages_and_resolves_label_names(google, wired):
    google.labels["work"] = [
        {"id": "INBOX", "name": "INBOX", "type": "system"},
        {"id": "Label_7", "name": "Receipts/2026", "type": "user"},
    ]
    google.labels["home"] = [{"id": "Label_9", "name": "receipts/2026", "type": "user"}]
    wired(["work", "home"], manage=("work", "home"))

    result = await server.gmail_modify_labels(
        uids=["work:a1", "work:a2", "home:h1"],
        add=["receipts/2026", "starred"],
        remove=["INBOX", "UNREAD"],
    )
    assert result["ok"] is True, result
    assert [r["uid"] for r in result["results"]] == ["work:a1", "work:a2", "home:h1"]
    remove = ["INBOX", "UNREAD"]
    assert sorted(google.writes) == [
        ("POST", "home", "/messages/batchModify",
         {"ids": ["h1"], "addLabelIds": ["Label_9", "STARRED"], "removeLabelIds": remove}),
        ("POST", "work", "/messages/batchModify",
         {"ids": ["a1", "a2"], "addLabelIds": ["Label_7", "STARRED"], "removeLabelIds": remove}),
    ]


async def test_untrash_is_allowed_and_threads_use_threads_modify(google, wired):
    wired(["work"], manage=("work",))
    result = await server.gmail_modify_labels(
        uids=["work:t1"], remove=["TRASH"], threads=True
    )
    assert result["ok"] is True and result["level"] == "threads"
    assert google.writes == [
        ("POST", "work", "/threads/t1/modify", {"addLabelIds": [], "removeLabelIds": ["TRASH"]})
    ]


async def test_modify_unknown_label_is_refused_before_writing(google, wired):
    wired(["work"], manage=("work",))
    result = await server.gmail_modify_labels(uids=["work:work1"], add=["Nope"])
    assert result["code"] == "bad_request" and "gmail_create_label" in result["message"]
    assert google.writes == []


async def test_modify_rejects_too_many_uids(google, wired):
    wired(["work"], manage=("work",))
    result = await server.gmail_modify_labels(
        uids=[f"work:m{i}" for i in range(101)], remove=["UNREAD"]
    )
    assert result["code"] == "bad_request" and google.writes == []


async def test_create_label_returns_existing_by_name(google, wired):
    wired(["work"], manage=("work",))
    created = await server.gmail_create_label(account="work", name="Triage/Later")
    assert created["ok"] is True and created["id"].startswith("Label_")
    again = await server.gmail_create_label(account="work", name="triage/later")
    assert again["id"] == created["id"] and again["existed"] is True
    assert [w[2] for w in google.writes] == ["/labels"]


@pytest.mark.parametrize("label", ["TRASH", "spam"])
async def test_create_filter_refuses_trash_or_spam(google, wired, label):
    wired(["work"], manage=("work",))
    result = await server.gmail_create_filter(
        account="work", criteria={"from": "x@y.com"}, action={"addLabels": [label]}
    )
    assert result["code"] == "forbidden_operation" and google.writes == []


async def test_create_filter_refuses_forwarding(google, wired):
    wired(["work"], manage=("work",))
    result = await server.gmail_create_filter(
        account="work", criteria={"from": "x@y.com"}, action={"forward": "evil@x.com"}
    )
    assert result["code"] == "forbidden_operation" and google.writes == []


async def test_create_filter_creates_missing_label_and_lists_names(google, wired):
    wired(["work"], manage=("work",))
    result = await server.gmail_create_filter(
        account="work", criteria={"from": "news@x.com"},
        action={"addLabels": ["Newsletters"], "removeLabels": ["INBOX"]},
    )
    assert result["ok"] is True and result["created_labels"] == ["Newsletters"]
    label_id = google.labels["work"][-1]["id"]
    assert result["action"] == {"addLabelIds": [label_id], "removeLabelIds": ["INBOX"]}

    listed = await server.gmail_list_filters(account="work")
    assert listed["filters"] == [{
        "id": result["id"], "criteria": {"from": "news@x.com"},
        "action": {"addLabels": ["Newsletters"], "removeLabels": ["INBOX"]},
    }]

    deleted = await server.gmail_delete_filter(account="work", filter_id=result["id"])
    assert deleted == {"ok": True, "acct": "work", "deleted": result["id"]}


async def test_create_filter_allows_one_user_label_only(google, wired):
    wired(["work"], manage=("work",))
    result = await server.gmail_create_filter(
        account="work", criteria={"from": "a@x.com"}, action={"addLabels": ["A", "B"]}
    )
    assert result["code"] == "bad_request" and "one user label" in result["message"]
    assert google.writes == []


async def test_create_filter_rejects_unknown_keys(google, wired):
    wired(["work"], manage=("work",))
    bad_criteria = await server.gmail_create_filter(
        account="work", criteria={"excludeChats": True}, action={"addLabels": ["STARRED"]}
    )
    bad_action = await server.gmail_create_filter(
        account="work", criteria={"from": "a"}, action={"markRead": True}
    )
    assert bad_criteria["code"] == bad_action["code"] == "bad_request"
    assert google.writes == []
