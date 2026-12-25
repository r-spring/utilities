"""Draft creation through the MCP tools, against the fake Gmail backend."""

from __future__ import annotations

import httpx
import pytest

from conftest import FakeMessage, make_account
from multigmail import server
from multigmail.aggregator import MultiGmail
from multigmail.compose import build_message
from multigmail.credentials import CredentialManager
from multigmail.cursors import CursorStore
from multigmail.http import HttpClient

DAY = 86_400_000


@pytest.fixture
def wired(google, store, monkeypatch):
    """Point the module-level runtime at the fake backend.

    `drafts` lists the aliases connected with gmail.compose; the rest are read-only.
    """

    def attach(aliases: list[str], drafts: tuple[str, ...] = ()) -> MultiGmail:
        for alias in aliases:
            store.add(make_account(alias, drafts=alias in drafts), overwrite=True)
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


def _writes(google) -> list[tuple[str, str, str]]:
    return [r for r in google.requests if r[0] != "GET"]


async def test_create_draft_builds_a_plain_message_from_the_account(google, wired):
    google.add_mailbox("work", [])
    wired(["work"], drafts=("work",))

    result = await server.gmail_create_draft(
        account="work",
        to=["Ann <ann@example.org>", "bob@example.org"],
        subject="Plans",
        body="Hello there",
        cc=["cc@example.org"],
        bcc=["hidden@example.org"],
    )
    assert result["ok"] is True
    assert result["acct"] == "work"
    assert result["draft_id"] == "r1" and result["message_id"]
    assert result["thread"] == result["message_id"]
    assert result["web_link"] == "https://mail.google.com/mail/u/work@example.com/#drafts"

    msg = google.draft_email("work", "r1")
    assert msg["From"] == "work@example.com"
    assert msg["To"] == "Ann <ann@example.org>, bob@example.org"
    assert msg["Cc"] == "cc@example.org"
    assert msg["Bcc"] == "hidden@example.org"
    assert msg["Subject"] == "Plans"
    # An HTML part is always added: Gmail hard-wraps plain-text-only drafts at ~70 columns.
    assert msg.get_content_type() == "multipart/alternative"
    assert msg.get_body(("plain",)).get_content().strip() == "Hello there"
    assert "Hello there" in msg.get_body(("html",)).get_content()
    assert _writes(google) == [("POST", "work", "/drafts")]


async def test_account_may_be_given_by_email_and_html_makes_alternative(google, wired):
    google.add_mailbox("work", [])
    wired(["work"], drafts=("work",))

    result = await server.gmail_create_draft(
        account="work@example.com", to="ann@example.org", subject="Hi",
        body="plain", html_body="<p>rich</p>",
    )
    assert result["ok"] is True and result["acct"] == "work"
    msg = google.draft_email("work", result["draft_id"])
    assert msg.get_content_type() == "multipart/alternative"
    kinds = [part.get_content_type() for part in msg.iter_parts()]
    assert kinds == ["text/plain", "text/html"]


async def test_reply_draft_threads_into_the_original_conversation(google, wired):
    google.add_mailbox(
        "work",
        [
            FakeMessage(
                "m1", DAY, thread_id="t9", subject="Budget",
                message_id_header="<orig@mail.example.org>",
                references="<root@mail.example.org>",
            )
        ],
    )
    wired(["work"], drafts=("work",))

    result = await server.gmail_create_draft(
        account="work", to=["someone@example.com"], subject="", body="Sounds good",
        reply_to_uid="work:m1",
    )
    assert result["ok"] is True
    assert result["thread"] == "t9"
    msg = google.draft_email("work", result["draft_id"])
    assert msg["Subject"] == "Re: Budget"
    assert msg["In-Reply-To"] == "<orig@mail.example.org>"
    assert msg["References"] == "<root@mail.example.org> <orig@mail.example.org>"

    # An explicit subject that already says "Re:" is not prefixed twice.
    again = await server.gmail_create_draft(
        account="work", to=["someone@example.com"], subject="RE: Budget", body="x",
        reply_to_uid="work:m1",
    )
    assert google.draft_email("work", again["draft_id"])["Subject"] == "RE: Budget"


async def test_reply_uid_from_another_account_is_rejected(google, wired):
    google.add_mailbox("work", [])
    google.add_mailbox("home", [FakeMessage("h1", DAY)])
    wired(["work", "home"], drafts=("work", "home"))

    result = await server.gmail_create_draft(
        account="work", to=["a@example.org"], subject="s", body="b", reply_to_uid="home:h1"
    )
    assert result["ok"] is False and result["code"] == "bad_request"
    assert _writes(google) == []


async def test_update_draft_replaces_content_and_keeps_the_thread(google, wired):
    google.add_mailbox(
        "work",
        [FakeMessage("m1", DAY, thread_id="t9", subject="Budget",
                     message_id_header="<orig@mail.example.org>")],
    )
    wired(["work"], drafts=("work",))
    created = await server.gmail_create_draft(
        account="work", to=["a@example.org"], subject="", body="v1", reply_to_uid="work:m1"
    )

    updated = await server.gmail_update_draft(
        account="work", draft_id=created["draft_id"], to=["b@example.org"],
        subject="Re: Budget (revised)", body="v2",
    )
    assert updated["ok"] is True
    assert updated["draft_id"] == created["draft_id"]
    assert updated["thread"] == "t9"
    assert updated["message_id"] != created["message_id"]
    msg = google.draft_email("work", created["draft_id"])
    assert msg["To"] == "b@example.org"
    assert msg["Subject"] == "Re: Budget (revised)"
    assert msg["In-Reply-To"] == "<orig@mail.example.org>"
    assert msg.get_body(("plain",)).get_content().strip() == "v2"
    assert ("PUT", "work", f"/drafts/{created['draft_id']}") in _writes(google)


async def test_update_of_unknown_or_malformed_draft_is_a_structured_error(google, wired):
    google.add_mailbox("work", [])
    wired(["work"], drafts=("work",))

    missing = await server.gmail_update_draft(
        account="work", draft_id="nope", to=["a@example.org"], subject="s", body="b"
    )
    assert missing["ok"] is False and missing["status"] == 404

    bad = await server.gmail_update_draft(
        account="work", draft_id="../messages/x", to=["a@example.org"], subject="s", body="b"
    )
    assert bad["ok"] is False and bad["code"] == "bad_request"
    assert _writes(google) == []


@pytest.mark.parametrize(
    "field",
    [
        {"subject": "hi\r\nBcc: attacker@evil.example"},
        {"subject": "hi\nX-Injected: 1"},
        {"to": ["ann@example.org\r\nBcc: attacker@evil.example"]},
        {"cc": ["x@example.org\nBcc: attacker@evil.example"]},
    ],
)
async def test_header_injection_is_rejected_before_anything_is_saved(google, wired, field):
    google.add_mailbox("work", [])
    wired(["work"], drafts=("work",))
    args = {"account": "work", "to": ["ann@example.org"], "subject": "ok", "body": "b"}
    args.update(field)

    result = await server.gmail_create_draft(**args)
    assert result["ok"] is False and result["code"] == "bad_request"
    assert google.drafts.get("work", {}) == {}
    assert _writes(google) == []


def test_builder_raises_on_header_injection_directly():
    with pytest.raises(ValueError):
        build_message("me@example.com", ["a@example.org"], "x\r\nBcc: e@evil.example", "b")


@pytest.mark.parametrize("bad", ["not-an-address", "a@b", "a@@b.com", "two words@x.com"])
async def test_invalid_addresses_are_rejected(google, wired, bad):
    google.add_mailbox("work", [])
    wired(["work"], drafts=("work",))
    result = await server.gmail_create_draft(account="work", to=[bad], subject="s", body="b")
    assert result["ok"] is False and result["code"] == "bad_request"
    assert _writes(google) == []


async def test_read_only_account_reports_drafts_not_enabled(google, wired):
    google.add_mailbox("work", [])
    wired(["work"])  # connected read-only

    result = await server.gmail_create_draft(
        account="work", to=["a@example.org"], subject="s", body="b"
    )
    assert result["ok"] is False
    assert result["code"] == "drafts_not_enabled"
    assert (
        "multigmail auth add --alias work --email work@example.com --reauth --drafts"
        in result["message"]
    )
    assert google.requests == []  # rejected before touching Google

    update = await server.gmail_update_draft(
        account="work", draft_id="r1", to=["a@example.org"], subject="s", body="b"
    )
    assert update["code"] == "drafts_not_enabled"


@pytest.mark.parametrize("account", ["", "all", "ALL", "  "])
async def test_writes_require_one_named_account(google, wired, account):
    google.add_mailbox("work", [])
    wired(["work"], drafts=("work",))
    result = await server.gmail_create_draft(
        account=account, to=["a@example.org"], subject="s", body="b"
    )
    assert result["ok"] is False and result["code"] == "bad_request"


async def test_unknown_account_is_a_structured_error(google, wired):
    google.add_mailbox("work", [])
    wired(["work"], drafts=("work",))
    result = await server.gmail_create_draft(
        account="ghost", to=["a@example.org"], subject="s", body="b"
    )
    assert result["ok"] is False and result["code"] == "account_not_found"


async def test_client_can_list_and_get_drafts(google, wired):
    google.add_mailbox("work", [])
    multi = wired(["work"], drafts=("work",))
    created = await server.gmail_create_draft(
        account="work", to=["a@example.org"], subject="Listed", body="b"
    )
    client = multi.client("work")
    listed = await client.list_drafts()
    assert [d["id"] for d in listed["drafts"]] == [created["draft_id"]]
    fetched = await client.get_draft(created["draft_id"])
    subjects = [h["value"] for h in fetched["message"]["payload"]["headers"]
                if h["name"] == "Subject"]
    assert subjects == ["Listed"]


async def test_draft_attaches_local_files_only_from_the_allowed_roots(
    google, wired, tmp_path, monkeypatch
):
    root = tmp_path / "docs"
    root.mkdir()
    (root / "plan.pdf").write_bytes(b"%PDF-1.7 fake")
    (root / ".secret").write_text("token")
    outside = tmp_path / "outside.txt"
    outside.write_text("private")
    monkeypatch.setenv("MULTIGMAIL_ATTACH_ROOTS", str(root))
    google.add_mailbox("work", [])
    wired(["work"], drafts=("work",))

    result = await server.gmail_create_draft(
        account="work", to="ann@example.org", subject="Plan", body="See attached",
        attachments=[str(root / "plan.pdf")],
    )
    assert result["ok"] is True
    msg = google.draft_email("work", result["draft_id"])
    assert msg.get_content_type() == "multipart/mixed"
    parts = list(msg.iter_attachments())
    assert [p.get_filename() for p in parts] == ["plan.pdf"]
    assert parts[0].get_content_type() == "application/pdf"
    assert parts[0].get_content() == b"%PDF-1.7 fake"

    for bad in (str(outside), str(root / ".secret"), str(root / "missing.pdf")):
        refused = await server.gmail_create_draft(
            account="work", to="ann@example.org", subject="x", body="x", attachments=[bad],
        )
        assert refused["ok"] is False
    assert len([r for r in google.requests if r[0] != "GET"]) == 1
