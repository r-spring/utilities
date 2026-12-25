"""MCP surface: registration, argument plumbing, and structured error returns."""

from __future__ import annotations

import httpx
import pytest

from conftest import GDOC, FakeFile, make_account, ts
from multidrive import server
from multidrive.aggregator import MultiDrive
from multidrive.credentials import CredentialManager
from multidrive.cursors import CursorStore
from multidrive.http import HttpClient

TOOLS = {
    "drive_accounts",
    "drive_search",
    "drive_get",
    "drive_read",
    "drive_download",
    "drive_list",
    "drive_shared_drives",
    # write tier (opt in per account)
    "drive_upload",
    "drive_replace",
    "drive_doc_replace_text",
}


@pytest.fixture
def wired(google, store, monkeypatch):
    def attach(aliases: list[str]) -> MultiDrive:
        for alias in aliases:
            store.add(make_account(alias), overwrite=True)
            if alias not in google.files:
                google.add_account(alias)
        http = HttpClient(httpx.AsyncClient(transport=google.transport()), max_retries=0)
        multi = MultiDrive(
            store, CredentialManager(store, http, persist_cache=False), http, CursorStore()
        )
        runtime = server.Runtime()
        runtime.multi = multi
        runtime.http = http
        monkeypatch.setattr(server, "RUNTIME", runtime)
        return multi

    return attach


def test_server_advertises_its_name():
    assert server.mcp.name == "multidrive"


async def test_every_tool_is_registered_with_a_description():
    tools = await server.mcp.list_tools()
    assert {tool.name for tool in tools} == TOOLS
    assert all(tool.description for tool in tools)


async def test_search_defaults_to_all_accounts(google, wired):
    google.add_account("work", [FakeFile("w1", "a", modified=ts(2))])
    google.add_account("home", [FakeFile("h1", "b", modified=ts(3))])
    wired(["work", "home"])
    result = await server.drive_search()
    assert [row["uid"] for row in result["results"]] == ["home:h1", "work:w1"]


async def test_search_arguments_reach_the_aggregator(google, wired):
    google.add_account("work", [FakeFile("w1", "Plan", GDOC, ts(2)),
                                FakeFile("w2", "Plan.txt", modified=ts(3))])
    google.add_account("home", [FakeFile("h1", "Plan", GDOC, ts(4))])
    wired(["work", "home"])
    result = await server.drive_search("name contains 'Plan'", accounts=["work"], mime="doc")
    assert result["accounts"] == ["work"]
    assert [r["uid"] for r in result["results"]] == ["work:w1"]


async def test_tools_return_structured_errors_instead_of_raising(google, wired):
    google.add_account("work", [FakeFile("i", "photo.jpg", "image/jpeg", content=b"\xff")])
    wired(["work"])

    unknown = await server.drive_get("ghost:x")
    assert unknown["ok"] is False and unknown["code"] == "account_not_found"
    malformed = await server.drive_read("no-separator")
    assert malformed["code"] == "bad_request"
    expired = await server.drive_search(cursor="nonexistent")
    assert expired["code"] == "cursor_expired"
    missing = await server.drive_get("work:nope")
    assert missing["code"] == "not_found"
    binary = await server.drive_read("work:i")
    assert binary == {"ok": False, "code": "binary", "message": binary["message"]}
    assert "use drive_download" in binary["message"]
    bad_date = await server.drive_search("x", modified_after="someday")
    assert bad_date["code"] == "bad_request"


async def test_read_download_list_and_shared_drives_through_tools(google, wired, tmp_path):
    root = google.root_id("work")
    google.add_account("work", [FakeFile("d", "Doc", GDOC, parents=[root],
                                         exports={"text/plain": b"body",
                                                  "application/pdf": b"%PDF"})])
    google.add_drive("work", "sd1", "Team")
    wired(["work"])
    assert (await server.drive_read("work:d"))["text"] == "body"
    saved = await server.drive_download("work:d", dest_dir=str(tmp_path))
    assert saved["path"].endswith("Doc.pdf")
    listed = await server.drive_list(account="work")
    assert [r["uid"] for r in listed["results"]] == ["work:d"]
    drives = await server.drive_shared_drives()
    assert drives["accounts"]["work"][0]["uid"] == "work:sd1"
    meta = await server.drive_get("work:d")
    assert meta["path"] == "My Drive/Doc"


async def test_accounts_tool_reports_health(google, wired):
    wired(["work", "dead"])
    google.dead_grants.add("dead")
    status = await server.drive_accounts()
    assert status["healthy"] == 1 and status["count"] == 2
