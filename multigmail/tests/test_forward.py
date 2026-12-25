"""Forward: gmail_forward_prepare saves a forward draft and returns a full preview."""

from __future__ import annotations

import httpx
import pytest

from conftest import FakeMessage, make_account
from multigmail import server
from multigmail.aggregator import MultiGmail
from multigmail.credentials import CredentialManager
from multigmail.cursors import CursorStore
from multigmail.http import HttpClient

LONG_BODY = "Line one of the original.\n" + ("x" * 60_000) + "\nLAST LINE OF THE ORIGINAL"


@pytest.fixture
def wired(google, store, monkeypatch):
    def attach(drafts: bool = True, send: bool = False) -> MultiGmail:
        acc = make_account("work", drafts=drafts)
        acc.send_enabled = send
        store.add(acc, overwrite=True)
        google.add_mailbox(
            "work",
            [
                FakeMessage(
                    id="m1",
                    internal_date=1,
                    sender="Angela <fcbc@gov.example>",
                    subject="RE: Copy request",
                    body=LONG_BODY,
                    attachments=[{"id": "a1", "name": "lease.pdf", "mime": "application/pdf"}],
                )
            ],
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


async def test_prepare_saves_a_forward_draft_and_never_sends(google, wired):
    wired()
    result = await server.gmail_forward_prepare(
        uid="work:m1", to="Morgan <morgan@example.org>", note="FYI, see below."
    )
    assert result["ok"] is True
    assert result["subject"] == "Fwd: RE: Copy request"
    assert result["to"] == ["Morgan <morgan@example.org>"]
    assert result["attachments"] == ["lease.pdf"]
    assert google.sent == []

    email = google.draft_email("work", result["draft_id"])
    assert email["To"] == "Morgan <morgan@example.org>"
    assert email["Subject"] == "Fwd: RE: Copy request"
    text = email.get_body(("plain",)).get_content()
    assert text.startswith("FYI, see below.")
    assert "---------- Forwarded message ---------" in text
    assert "From: Angela <fcbc@gov.example>" in text
    assert "LAST LINE OF THE ORIGINAL" in text
    names = [p.get_filename() for p in email.iter_attachments()]
    assert names == ["lease.pdf"]


async def test_preview_holds_recipients_and_the_entire_original(google, wired):
    wired()
    result = await server.gmail_forward_prepare(uid="work:m1", to=["morgan@example.org"])
    preview = result["preview"]
    assert "Forward to:   morgan@example.org" in preview
    assert "Sending from: work@example.com" in preview
    assert "Attachments:  lease.pdf" in preview
    assert "From:    Angela <fcbc@gov.example>" in preview
    # Nothing cut, however long the original is.
    assert LONG_BODY in preview
    assert preview.rstrip().splitlines()[-2] == (
        "Forward this to morgan@example.org? Answer yes or no."
    )
    assert "yes" in result["assistant_must"]


async def test_prepare_then_send_on_yes(google, wired):
    wired(send=True)
    prepared = await server.gmail_forward_prepare(uid="work:m1", to="morgan@example.org")
    sent = await server.gmail_send_draft(account="work", draft_id=prepared["draft_id"])
    assert sent["ok"] is True and sent["subject"] == "Fwd: RE: Copy request"
    assert google.sent == [("work", prepared["draft_id"])]


async def test_prepare_needs_a_recipient(google, wired):
    wired()
    result = await server.gmail_forward_prepare(uid="work:m1", to=[])
    assert result["ok"] is False and result["code"] == "bad_request"


async def test_prepare_refused_on_read_only_account(google, wired):
    wired(drafts=False)
    result = await server.gmail_forward_prepare(uid="work:m1", to="morgan@example.org")
    assert result["ok"] is False and result["code"] == "drafts_not_enabled"


async def test_existing_fwd_prefix_is_not_doubled(google, wired, store):
    wired()
    google.mailboxes["work"][0].subject = "Fwd: already"
    result = await server.gmail_forward_prepare(uid="work:m1", to="morgan@example.org")
    assert result["subject"] == "Fwd: already"
