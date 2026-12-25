"""MCP surface: registration, argument plumbing, and structured error returns."""

from __future__ import annotations

import httpx
import pytest

from conftest import FakeMessage, assert_private_file, make_account
from multigmail import server
from multigmail.aggregator import MultiGmail
from multigmail.credentials import CredentialManager
from multigmail.cursors import CursorStore
from multigmail.http import HttpClient

DAY = 86_400_000


@pytest.fixture
def wired(google, store, monkeypatch):
    """Point the module-level runtime at the fake backend."""

    def attach(aliases: list[str]) -> MultiGmail:
        for alias in aliases:
            store.add(make_account(alias), overwrite=True)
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


def test_server_advertises_its_name_and_version():
    from multigmail import __version__

    assert server.mcp.name == "multigmail"
    assert getattr(server.mcp, "version", __version__) in (__version__, "")
    assert "Gmail query syntax" in server.INSTRUCTIONS


async def test_every_tool_is_registered_with_a_description():
    tools = await server.mcp.list_tools()
    names = {tool.name for tool in tools}
    assert names == {
        "gmail_accounts",
        "contacts_search",
        "gmail_search",
        "gmail_get_message",
        "gmail_get_thread",
        "gmail_get_raw",
        "gmail_labels",
        "gmail_get_attachment",
        "gmail_connect_help",
        "gmail_create_draft",
        "gmail_update_draft",
        "gmail_create_label",
        "gmail_modify_labels",
        "gmail_list_filters",
        "gmail_create_filter",
        "gmail_delete_filter",
        "gmail_send_draft",
        "gmail_forward_prepare",
    }
    assert all(tool.description for tool in tools)


async def test_search_defaults_to_all_accounts(google, wired):
    google.add_mailbox("work", [FakeMessage("w1", 2 * DAY)])
    google.add_mailbox("personal", [FakeMessage("p1", 3 * DAY)])
    wired(["work", "personal"])

    result = await server.gmail_search()
    assert [row["uid"] for row in result["results"]] == ["personal:p1", "work:w1"]


async def test_search_arguments_reach_the_aggregator(google, wired):
    google.add_mailbox("work", [FakeMessage("w1", DAY, subject="invoice")])
    google.add_mailbox("personal", [FakeMessage("p1", 2 * DAY, subject="invoice")])
    wired(["work", "personal"])

    result = await server.gmail_search(
        query="subject:invoice", accounts=["work"], limit=1, include_body=True
    )
    assert result["accounts"] == ["work"]
    assert result["results"][0]["body"] == "body text"


async def test_thread_mode_toggle(google, wired):
    google.add_mailbox(
        "work",
        [
            FakeMessage("m1", DAY, thread_id="t1"),
            FakeMessage("m2", 2 * DAY, thread_id="t1"),
        ],
    )
    wired(["work"])
    result = await server.gmail_search(threads=True)
    assert result["results"][0]["uid"] == "work:t1"
    assert result["results"][0]["messages"] == 2


async def test_cursor_paging_through_the_tool(google, wired):
    google.add_mailbox("work", [FakeMessage(f"w{i}", i * DAY) for i in range(1, 11)])
    wired(["work"])

    first = await server.gmail_search(limit=4)
    assert len(first["results"]) == 4 and first["cursor"]
    second = await server.gmail_search(cursor=first["cursor"], limit=4)
    assert len(second["results"]) == 4
    assert not {r["uid"] for r in first["results"]} & {r["uid"] for r in second["results"]}


async def test_tools_return_structured_errors_instead_of_raising(google, wired):
    google.add_mailbox("work", [FakeMessage("w1", DAY)])
    wired(["work"])

    unknown = await server.gmail_get_message("ghost:m1")
    assert unknown == {
        "ok": False,
        "code": "account_not_found",
        "message": unknown["message"],
    }

    malformed = await server.gmail_get_message("no-separator")
    assert malformed["code"] == "bad_request"

    expired = await server.gmail_search(cursor="nonexistent")
    assert expired["code"] == "cursor_expired"


async def test_get_message_and_thread_and_raw(google, wired):
    google.add_mailbox(
        "work",
        [
            FakeMessage("m1", DAY, thread_id="t1", body="one"),
            FakeMessage("m2", 2 * DAY, thread_id="t1", body="two"),
        ],
    )
    wired(["work"])

    msg = await server.gmail_get_message("work:m1")
    assert msg["body"] == "one"

    thread = await server.gmail_get_thread("work:t1")
    assert [m["body"] for m in thread["messages"]] == ["one", "two"]

    raw = await server.gmail_get_raw("work:m1")
    assert raw["raw"]


@pytest.fixture
def downloads(tmp_path, monkeypatch):
    path = tmp_path / "dl"
    monkeypatch.setenv("MULTIGMAIL_DOWNLOAD_DIR", str(path))
    return path


async def test_attachment_is_saved_inside_the_download_directory(google, wired, downloads):
    google.add_mailbox(
        "work", [FakeMessage("m1", DAY, attachments=[{"id": "a1", "name": "x.pdf"}])]
    )
    wired(["work"])

    saved = await server.gmail_get_attachment("work:m1", "a1", save_to="x.pdf")
    target = downloads / "x.pdf"
    assert target.read_bytes() == b"pdf"
    assert saved["bytes"] == 3 and saved["saved_to"] == str(target)
    assert_private_file(target)  # 0600 on Unix; user/SYSTEM-only DACL on Windows

    # An existing file is never replaced.
    again = await server.gmail_get_attachment("work:m1", "a1", save_to="x.pdf")
    assert again["ok"] is False and again["code"] == "bad_request"

    inline = await server.gmail_get_attachment("work:m1", "a1")
    assert inline["data"]


@pytest.mark.parametrize(
    "name",
    ["../x.pdf", "<abs>", "~/.bashrc", "sub/x.pdf", "..", ".", "", "a\\b.pdf"],
)
async def test_save_to_refuses_anything_but_a_bare_file_name(
    google, wired, downloads, name, tmp_path, monkeypatch
):
    """Attachment bytes come from the sender; save_to may come from the email's text.

    A path would turn a read-only connector into a write-anywhere primitive
    (~/.bashrc, ~/.ssh/authorized_keys), so it is refused before any fetch.
    """
    # Contain a regression: if this check ever breaks, the write lands in tmp,
    # not in the real home or working directory (it once overwrote ~/.bashrc).
    sandbox = tmp_path / "sandbox" / "cwd"
    sandbox.mkdir(parents=True)
    monkeypatch.setenv("HOME", str(tmp_path / "sandbox"))
    monkeypatch.chdir(sandbox)
    if name == "<abs>":
        name = str(tmp_path / "sandbox" / "abs.pdf")
    google.add_mailbox(
        "work", [FakeMessage("m1", DAY, attachments=[{"id": "a1", "name": "x.pdf"}])]
    )
    wired(["work"])
    result = await server.gmail_get_attachment("work:m1", "a1", save_to=name)
    assert result["ok"] is False and result["code"] == "bad_request"
    assert not any("/attachments/" in call for call in google.gmail_calls)


async def test_save_to_does_not_follow_a_planted_symlink(google, wired, downloads, tmp_path):
    google.add_mailbox(
        "work", [FakeMessage("m1", DAY, attachments=[{"id": "a1", "name": "x.pdf"}])]
    )
    wired(["work"])
    victim = tmp_path / "victim"
    victim.write_text("keep me")
    downloads.mkdir(parents=True, exist_ok=True)
    try:
        (downloads / "link.pdf").symlink_to(victim)
    except OSError as exc:  # Windows without Developer Mode / SeCreateSymbolicLinkPrivilege
        pytest.skip(f"this host cannot create symlinks: {exc}")

    result = await server.gmail_get_attachment("work:m1", "a1", save_to="link.pdf")
    assert result["ok"] is False
    assert victim.read_text() == "keep me"


async def test_oversized_attachment_is_refused(google, wired, monkeypatch):
    import dataclasses

    from multigmail import aggregator

    google.add_mailbox(
        "work", [FakeMessage("m1", DAY, attachments=[{"id": "a1", "name": "x.pdf"}])]
    )
    wired(["work"])
    monkeypatch.setattr(
        aggregator, "SETTINGS", dataclasses.replace(aggregator.SETTINGS, max_attachment_bytes=2)
    )
    result = await server.gmail_get_attachment("work:m1", "a1")
    assert result["ok"] is False and result["code"] == "too_large"


async def test_accounts_tool_reports_health(google, wired):
    google.add_mailbox("work", [FakeMessage("m1", DAY)])
    google.add_mailbox("dead", [FakeMessage("d1", DAY)])
    wired(["work", "dead"])
    google.dead_grants.add("dead")

    status = await server.gmail_accounts()
    assert status["healthy"] == 1 and status["count"] == 2

    cached = await server.gmail_accounts(probe=False)
    assert cached["count"] == 2 and "ok" not in cached["accounts"][0]


async def test_connect_help_names_the_accounts_needing_attention(google, wired, store):
    google.add_mailbox("work", [FakeMessage("m1", DAY)])
    wired(["work"])
    store.update("work", needs_reauth=True)

    help_text = await server.gmail_connect_help()
    assert help_text["needs_reauth"] == ["work"]
    assert "auth add" in help_text["add_account"]
    assert "delegate" in help_text["add_workspace_domain"]
    assert "--drafts" in help_text["enable_drafts"]
    assert help_text["drafts_enabled"] == []
    assert help_text["manage_enabled"] == []
    assert "--reauth --manage" in help_text["enable_manage"]
