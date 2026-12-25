"""Send tier: gmail_send_draft sends a saved draft, only on send-enabled accounts."""

from __future__ import annotations

import httpx
import pytest

from conftest import make_account
from multigmail import cli, server
from multigmail.aggregator import MultiGmail
from multigmail.credentials import CredentialManager
from multigmail.cursors import CursorStore
from multigmail.http import HttpClient
from multigmail.store import AccountStore


@pytest.fixture
def wired(google, store, monkeypatch):
    def attach(alias: str, drafts: bool = True, send: bool = False) -> MultiGmail:
        acc = make_account(alias, drafts=drafts)
        acc.send_enabled = send
        store.add(acc, overwrite=True)
        google.add_mailbox(alias, [])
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


async def _draft(account: str = "work") -> str:
    made = await server.gmail_create_draft(
        account=account, to=["Ann <ann@example.org>"], subject="Hello", body="Hi Ann"
    )
    assert made["ok"] is True
    return made["draft_id"]


async def test_send_enabled_account_sends_the_saved_draft(google, wired):
    wired("work", send=True)
    draft_id = await _draft()

    result = await server.gmail_send_draft(account="work", draft_id=draft_id)

    assert result["ok"] is True and result["sent"] is True
    assert result["subject"] == "Hello"
    assert "ann@example.org" in result["to"]
    assert google.sent == [("work", draft_id)]
    assert draft_id not in google.drafts["work"]


async def test_account_without_send_switch_is_refused_and_nothing_sent(google, wired):
    wired("work", send=False)
    draft_id = await _draft()

    result = await server.gmail_send_draft(account="work", draft_id=draft_id)

    assert result["ok"] is False and result["code"] == "send_not_enabled"
    assert "multigmail auth send work --on" in result["message"]
    assert google.sent == []


async def test_read_only_account_is_refused_even_with_switch(google, wired):
    wired("work", drafts=False, send=True)
    result = await server.gmail_send_draft(account="work", draft_id="r1")
    assert result["ok"] is False and result["code"] == "drafts_not_enabled"
    assert google.sent == []


@pytest.mark.parametrize("bad", ["", "../x", "r1/send", "all"])
async def test_malformed_draft_id_is_refused(google, wired, bad):
    wired("work", send=True)
    result = await server.gmail_send_draft(account="work", draft_id=bad if bad != "all" else "a b")
    assert result["ok"] is False and result["code"] == "bad_request"
    assert google.sent == []


async def test_account_all_is_refused(google, wired):
    wired("work", send=True)
    result = await server.gmail_send_draft(account="all", draft_id="r1")
    assert result["ok"] is False and result["code"] == "bad_request"


async def test_missing_draft_fails_before_any_send(google, wired):
    wired("work", send=True)
    result = await server.gmail_send_draft(account="work", draft_id="r999")
    assert result["ok"] is False
    assert google.sent == []
    assert not any(path.endswith("send") for _, _, path in google.requests)


def test_cli_send_switch_on_and_off(store, capsys):
    store.add(make_account("work", drafts=True))
    assert cli.main(["auth", "send", "work", "--on"]) == 0
    assert AccountStore().get("work").send_enabled is True
    assert cli.main(["auth", "send", "work", "--off"]) == 0
    assert AccountStore().get("work").send_enabled is False


def test_cli_send_on_refused_without_draft_access(store, capsys):
    store.add(make_account("ro"))
    assert cli.main(["auth", "send", "ro", "--on"]) == 2
    assert AccountStore().get("ro").send_enabled is False
    assert "--drafts" in capsys.readouterr().err


def test_unknown_future_fields_are_ignored_on_load(store):
    store.add(make_account("new", drafts=True))
    doc = store.file.read({})
    doc["accounts"]["new"]["field_from_a_future_version"] = 1
    store.file.write(doc)
    assert AccountStore().get("new").alias == "new"


def test_old_store_records_load_with_send_off(store):
    # A record written before the send tier existed has no send_enabled key.
    store.add(make_account("old", drafts=True))
    doc = store.file.read({})
    doc["accounts"]["old"].pop("send_enabled", None)
    store.file.write(doc)
    assert AccountStore().get("old").send_enabled is False
