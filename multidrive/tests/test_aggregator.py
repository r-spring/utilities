"""Fan-out behaviour: merge order, error isolation, paging, reads, downloads, listing."""

from __future__ import annotations

import io
from pathlib import Path

import pytest

from conftest import FOLDER, GDOC, GSHEET, GSLIDES, XLSX, FakeFile, dump, no_sleep, ts
from multidrive.errors import (
    AccountNotFound,
    CursorExpired,
    DriveApiDisabled,
    ReadRefused,
)


def tune(monkeypatch, **overrides) -> None:
    """Swap in Settings overrides everywhere they are read."""
    from multidrive import aggregator, drive
    from multidrive.config import Settings

    settings = Settings(**overrides)
    monkeypatch.setattr(aggregator, "SETTINGS", settings)
    monkeypatch.setattr(drive, "SETTINGS", settings)


def xlsx_bytes(sheets: dict[str, list[list]]) -> bytes:
    from openpyxl import Workbook

    wb = Workbook()
    wb.remove(wb.active)
    for title, rows in sheets.items():
        ws = wb.create_sheet(title)
        for row in rows:
            ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def pdf_bytes(pages: list[str]) -> bytes:
    import pymupdf

    doc = pymupdf.open()
    for text in pages:
        page = doc.new_page()
        page.insert_text((72, 72), text)
    data = doc.tobytes()
    doc.close()
    return data


# --------------------------------------------------------------------------- #
# search
# --------------------------------------------------------------------------- #

async def test_search_merges_accounts_newest_first(google, build):
    google.add_account("work", [FakeFile("w1", "Budget A", modified=ts(3)),
                                FakeFile("w2", "Budget B", modified=ts(1))])
    google.add_account("home", [FakeFile("h1", "Budget C", modified=ts(2)),
                                FakeFile("h2", "Budget D", modified=ts(4))])
    multi = build(["work", "home"])

    result = await multi.search("name contains 'Budget'")
    assert [r["uid"] for r in result["results"]] == ["home:h2", "work:w1", "home:h1", "work:w2"]
    assert result["accounts"] == ["home", "work"]
    first = result["results"][0]
    assert first["acct"] == "home" and first["id"] == "h2" and first["name"] == "Budget D"
    assert first["drive"] == "my drive" and first["owners"] == ["owner@example.com"]
    assert first["modified"] == ts(4) and first["link"].endswith("/h2/view")
    assert "errors" not in result and "cursor" not in result


async def test_search_request_shape_all_drives_and_trash_filter(google, build):
    google.add_account("work", [FakeFile("w1", "x")])
    multi = build(["work"])
    await multi.search("name contains 'x'")
    (_, _, _, params), = google.calls("work", "/files")
    assert params["corpora"] == "allDrives"
    assert params["includeItemsFromAllDrives"] == "true"
    assert params["supportsAllDrives"] == "true"
    assert params["orderBy"] == "modifiedTime desc"
    assert params["q"].endswith("and trashed = false")
    assert "files(" in params["fields"] and "webViewLink" in params["fields"]


async def test_shared_drive_results_carry_their_drive_id(google, build):
    google.add_account("work", [FakeFile("m1", "notes", modified=ts(1))])
    google.add_drive("work", "sd1", "Team")
    google.files["work"]["s1"] = FakeFile("s1", "team notes", modified=ts(5),
                                          parents=["sd1"], drive_id="sd1")
    multi = build(["work"])

    both = await multi.search("name contains 'notes'")
    assert [(r["uid"], r["drive"]) for r in both["results"]] == [
        ("work:s1", "sd1"), ("work:m1", "my drive")
    ]
    mine = await multi.search("name contains 'notes'", shared_drives=False)
    assert [r["uid"] for r in mine["results"]] == ["work:m1"]
    params = google.calls("work", "/files")[-1][3]
    assert "corpora" not in params and "includeItemsFromAllDrives" not in params


async def test_trashed_files_never_appear(google, build):
    google.add_account("work", [FakeFile("w1", "keep"), FakeFile("w2", "gone", trashed=True)])
    multi = build(["work"])
    result = await multi.search("")
    assert [r["id"] for r in result["results"]] == ["w1"]


async def test_plain_text_fulltext_is_sorted_locally_and_never_sends_orderby(google, build):
    google.add_account("work", [FakeFile("a", "alpha lease", modified=ts(1)),
                                FakeFile("b", "beta lease", modified=ts(9)),
                                FakeFile("c", "gamma lease", modified=ts(5))])
    google.add_account("home", [FakeFile("h", "home lease", modified=ts(7))])
    multi = build(["work", "home"])

    result = await multi.search("lease")
    assert [r["uid"] for r in result["results"]] == ["work:b", "home:h", "work:c", "work:a"]
    assert all("orderBy" not in p for (_, _, _, p) in google.calls(path="/files"))
    assert result["q"] == "fullText contains 'lease' and trashed = false"


async def test_fulltext_window_caps_and_says_so(google, build, monkeypatch):
    tune(monkeypatch, fulltext_window=3, page_size=2)
    google.add_account("work", [FakeFile(f"f{i}", f"doc {i} memo", modified=ts(i))
                                for i in range(1, 9)])
    multi = build(["work"])
    result = await multi.search("memo", limit=50)
    assert result["capped"] == ["work"] and "note" in result
    assert len(result["results"]) == 4  # two pages of two, then the window stops
    modified = [r["modified"] for r in result["results"]]
    assert modified == sorted(modified, reverse=True)


async def test_mime_and_modified_after_filters(google, build):
    google.add_account("work", [
        FakeFile("d1", "Plan", GDOC, ts(10)),
        FakeFile("d2", "Old plan", GDOC, ts(2)),
        FakeFile("p1", "Plan.pdf", "application/pdf", ts(11)),
    ])
    multi = build(["work"])
    result = await multi.search("", mime="doc", modified_after="2026-01-05")
    assert [r["id"] for r in result["results"]] == ["d1"]


async def test_one_broken_account_does_not_sink_the_search(google, build):
    google.add_account("work", [FakeFile("w1", "report", modified=ts(2))])
    google.add_account("dead", [FakeFile("d1", "report", modified=ts(3))])
    google.add_account("off", [FakeFile("o1", "report", modified=ts(4))])
    multi = build(["work", "dead", "off"])
    google.dead_grants.add("dead")
    google.fail("off", 403, "accessNotConfigured")

    result = await multi.search("name contains 'report'")
    assert [r["uid"] for r in result["results"]] == ["work:w1"]
    errors = {e["acct"]: e for e in result["errors"]}
    assert errors["dead"]["code"] == "reauth_required"
    assert errors["off"]["code"] == "drive_api_disabled"
    assert "123456789012" in errors["off"]["message"]


async def test_rate_limit_is_retried_inside_one_account(google, build, monkeypatch):
    no_sleep(monkeypatch)
    google.add_account("work", [FakeFile("w1", "x")])
    multi = build(["work"], max_retries=3)
    google.fail("work", 403, "userRateLimitExceeded", times=2)
    result = await multi.search("")
    assert [r["id"] for r in result["results"]] == ["w1"] and "errors" not in result


async def test_cursor_paging_is_exact_across_accounts(google, build, monkeypatch):
    tune(monkeypatch, page_size=3)
    google.add_account("work", [FakeFile(f"w{i}", f"w{i}", modified=ts(2 * i))
                                for i in range(1, 8)])
    google.add_account("home", [FakeFile(f"h{i}", f"h{i}", modified=ts(2 * i + 1))
                                for i in range(1, 8)])
    multi = build(["work", "home"])

    seen: list[str] = []
    page = await multi.search("", limit=4)
    while True:
        seen += [r["modified"] for r in page["results"]]
        if "cursor" not in page:
            break
        page = await multi.search(cursor=page["cursor"], limit=4)
    assert len(seen) == 14 and seen == sorted(seen, reverse=True)
    with pytest.raises(CursorExpired):
        await multi.search(cursor="never-issued")


async def test_incomplete_search_is_reported(google, build, monkeypatch):
    google.add_account("work", [FakeFile("w1", "x")])
    multi = build(["work"])
    real = google._page

    def flagged(items, params, key):
        resp = real(items, params, key)
        import json

        body = json.loads(resp.content)
        body["incompleteSearch"] = True
        from httpx import Response

        return Response(200, json=body)

    monkeypatch.setattr(google, "_page", flagged)
    assert (await multi.search(""))["incomplete"] == ["work"]


async def test_unknown_account_selection_raises(build):
    multi = build(["work"])
    with pytest.raises(AccountNotFound):
        await multi.search("", accounts=["ghost"])


# --------------------------------------------------------------------------- #
# get + path
# --------------------------------------------------------------------------- #

async def test_get_returns_metadata_and_my_drive_path(google, build):
    root = google.root_id("work")
    google.add_account("work", [
        FakeFile("f1", "Projects", FOLDER, parents=[root]),
        FakeFile("f2", "KYC", FOLDER, parents=["f1"]),
        FakeFile("doc", "Canon", GDOC, parents=["f2"]),
    ])
    multi = build(["work"])
    meta = await multi.get("work:doc")
    assert meta["path"] == "My Drive/Projects/KYC/Canon"
    assert meta["uid"] == "work:doc" and meta["mime"] == GDOC


async def test_get_path_uses_the_shared_drive_name(google, build):
    google.add_account("work")
    google.add_drive("work", "sd1", "Salt Team")
    google.files["work"]["f1"] = FakeFile("f1", "Ops", FOLDER, parents=["sd1"], drive_id="sd1")
    google.files["work"]["x"] = FakeFile("x", "roster.csv", parents=["f1"], drive_id="sd1")
    multi = build(["work"])
    meta = await multi.get("work:x")
    assert meta["path"] == "[Salt Team]/Ops/roster.csv"
    assert meta["drive"] == "sd1"
    assert google.calls("work", "/drives/sd1")


async def test_get_path_stops_at_an_invisible_parent(google, build):
    google.add_account("work", [FakeFile("x", "shared.txt", parents=["hidden"])])
    multi = build(["work"])
    assert (await multi.get("work:x"))["path"] == ".../shared.txt"


async def test_get_path_depth_is_capped(google, build, monkeypatch):
    tune(monkeypatch, path_depth=2)
    root = google.root_id("work")
    google.add_account("work", [
        FakeFile("a", "A", FOLDER, parents=[root]),
        FakeFile("b", "B", FOLDER, parents=["a"]),
        FakeFile("c", "C", FOLDER, parents=["b"]),
        FakeFile("x", "x.txt", parents=["c"]),
    ])
    multi = build(["work"])
    assert (await multi.get("work:x"))["path"] == ".../B/C/x.txt"


async def test_malformed_uid_is_a_value_error(build):
    multi = build(["work"])
    with pytest.raises(ValueError, match="malformed uid"):
        await multi.get("no-separator")


# --------------------------------------------------------------------------- #
# read
# --------------------------------------------------------------------------- #

async def test_read_google_doc_exports_plain_text(google, build):
    google.add_account("work", [FakeFile("d", "Doc", GDOC,
                                         exports={"text/plain": b"\xef\xbb\xbfHello doc"})])
    multi = build(["work"])
    result = await multi.read("work:d")
    assert result["text"] == "Hello doc" and result["via"] == "export:text/plain"
    params = google.calls("work", "/files/d/export")[0][3]
    assert params["mimeType"] == "text/plain"


async def test_read_google_slides_exports_plain_text(google, build):
    google.add_account("work", [FakeFile("s", "Deck", GSLIDES,
                                         exports={"text/plain": b"Slide one\nSlide two"})])
    multi = build(["work"])
    assert (await multi.read("work:s"))["text"] == "Slide one\nSlide two"


async def test_read_google_sheet_renders_every_tab(google, build):
    data = xlsx_bytes({
        "Budget": [["item", "cost"], ["desk", 1200], ["lamp", 350.5]],
        "Notes": [["who", "said"], ["Morgan", 'hello, "world"']],
    })
    google.add_account("work", [FakeFile("g", "Money", GSHEET, exports={XLSX: data})])
    multi = build(["work"])
    result = await multi.read("work:g")
    assert result["via"] == "export:xlsx" and result["sheets"] == ["Budget", "Notes"]
    text = result["text"]
    assert "## Sheet: Budget\nitem,cost\ndesk,1200\nlamp,350.5\n" in text
    assert '## Sheet: Notes\nwho,said\nMorgan,"hello, ""world"""\n' in text
    assert google.calls("work", "/files/g/export")[0][3]["mimeType"] == XLSX


async def test_read_uploaded_xlsx_uses_the_same_renderer(google, build):
    data = xlsx_bytes({"One": [["a", 1]], "Two": [["b", 2]]})
    google.add_account("work", [FakeFile("x", "book.xlsx", XLSX, content=data)])
    result = await build(["work"]).read("work:x")
    assert result["via"] == "xlsx" and "## Sheet: Two\nb,2" in result["text"]


async def test_read_pdf_extracts_text(google, build):
    google.add_account("work", [FakeFile("p", "lease.pdf", "application/pdf",
                                         content=pdf_bytes(["First page text", "Second page"]))])
    result = await build(["work"]).read("work:p")
    assert result["via"] == "pdf" and result["pages"] == 2
    assert "First page text" in result["text"] and "Second page" in result["text"]
    assert google.calls("work", "/files/p")[-1][3]["alt"] == "media"


async def test_read_plain_text_and_code_files(google, build):
    google.add_account("work", [
        FakeFile("t", "notes.txt", "text/plain", content="café notes".encode()),
        FakeFile("j", "data.json", "application/json", content=b'{"a": 1}'),
        FakeFile("m", "README.md", "application/octet-stream", content=b"# Title"),
    ])
    multi = build(["work"])
    assert (await multi.read("work:t"))["text"] == "café notes"
    assert (await multi.read("work:j"))["text"] == '{"a": 1}'
    assert (await multi.read("work:m"))["via"] == "text"


async def test_read_refuses_binaries_with_the_download_hint(google, build):
    google.add_account("work", [
        FakeFile("i", "photo.jpg", "image/jpeg", content=b"\xff\xd8\xff"),
        FakeFile("z", "archive.bin", "application/octet-stream", content=b"\x00\x01"),
        FakeFile("f", "A folder", FOLDER),
        FakeFile("fm", "Survey", "application/vnd.google-apps.form"),
    ])
    multi = build(["work"])
    for uid in ("work:i", "work:z", "work:fm"):
        with pytest.raises(ReadRefused) as exc:
            await multi.read(uid)
        assert exc.value.code == "binary" and "use drive_download" in str(exc.value)
    with pytest.raises(ReadRefused) as exc:
        await multi.read("work:f")
    assert exc.value.code == "folder"


async def test_read_truncates_to_max_chars(google, build):
    google.add_account("work", [FakeFile("t", "big.txt", content=b"x" * 5000)])
    result = await build(["work"]).read("work:t", max_chars=100)
    assert result["truncated"] is True and len(result["text"]) == 100
    assert result["total_chars"] == 5000


async def test_read_follows_a_shortcut_to_its_target(google, build):
    google.add_account("work", [
        FakeFile("d", "Doc", GDOC, exports={"text/plain": b"target body"}),
        FakeFile("s", "Doc shortcut", "application/vnd.google-apps.shortcut",
                 shortcut_target="d"),
    ])
    result = await build(["work"]).read("work:s")
    assert result["text"] == "target body" and result["uid"] == "work:d"


# --------------------------------------------------------------------------- #
# download
# --------------------------------------------------------------------------- #

async def test_download_exports_docs_to_pdf_and_sheets_to_xlsx(google, build, tmp_path):
    google.add_account("work", [
        FakeFile("d", "Plan: v2", GDOC, exports={"application/pdf": b"%PDF-doc"}),
        FakeFile("g", "Money", GSHEET, exports={XLSX: b"PK-sheet"}),
        FakeFile("s", "Deck", GSLIDES, exports={"application/pdf": b"%PDF-deck"}),
    ])
    multi = build(["work"])
    doc = await multi.download("work:d", dest_dir=str(tmp_path))
    assert Path(doc["path"]).name == "Plan_ v2.pdf"
    assert Path(doc["path"]).read_bytes() == b"%PDF-doc"
    assert doc["mime"] == "application/pdf" and doc["exported_from"] == GDOC
    sheet = await multi.download("work:g", dest_dir=str(tmp_path))
    assert sheet["path"].endswith("Money.xlsx") and sheet["bytes"] == 8
    deck = await multi.download("work:s", dest_dir=str(tmp_path))
    assert deck["path"].endswith("Deck.pdf")


async def test_download_binary_to_default_folder_without_overwriting(google, build, home):
    from multidrive import config

    google.add_account("work", [FakeFile("i", "photo.jpg", "image/jpeg", content=b"JPEGDATA")])
    multi = build(["work"])
    first = await multi.download("work:i")
    second = await multi.download("work:i")
    assert Path(first["path"]).parent == config.downloads_dir()
    assert Path(first["path"]).name == "photo.jpg"
    assert Path(second["path"]).name == "photo (1).jpg"
    assert Path(second["path"]).read_bytes() == b"JPEGDATA"
    assert "exported_from" not in first
    assert not list(config.downloads_dir().glob("*.part"))


async def test_download_refuses_folders(google, build, tmp_path):
    google.add_account("work", [FakeFile("f", "Folder", FOLDER)])
    with pytest.raises(ReadRefused):
        await build(["work"]).download("work:f", dest_dir=str(tmp_path))


# --------------------------------------------------------------------------- #
# list + shared drives + status
# --------------------------------------------------------------------------- #

async def test_list_root_folders_first(google, build):
    root = google.root_id("work")
    google.add_account("work", [
        FakeFile("b", "b.txt", parents=[root]),
        FakeFile("a", "Archive", FOLDER, parents=[root]),
        FakeFile("c", "a.txt", parents=[root]),
        FakeFile("n", "nested.txt", parents=["a"]),
    ])
    multi = build(["work"])
    result = await multi.list()
    assert [r["name"] for r in result["results"]] == ["Archive", "a.txt", "b.txt"]
    assert result["folder"]["name"] == "My Drive" and result["acct"] == "work"
    sub = await multi.list("work:a")
    assert [r["name"] for r in sub["results"]] == ["nested.txt"]


async def test_list_shared_drive_root_uses_the_drive_corpus(google, build):
    google.add_account("work")
    google.add_drive("work", "sd1", "Salt Team")
    google.files["work"]["x"] = FakeFile("x", "plan.txt", parents=["sd1"], drive_id="sd1")
    multi = build(["work"])
    result = await multi.list("work:sd1")
    assert [r["uid"] for r in result["results"]] == ["work:x"]
    assert result["folder"] == {"uid": "work:sd1", "name": "Salt Team", "drive": "sd1"}
    params = google.calls("work", "/files")[-1][3]
    assert params["corpora"] == "drive" and params["driveId"] == "sd1"


async def test_list_paging_with_cursor(google, build):
    root = google.root_id("work")
    google.add_account("work", [FakeFile(f"f{i}", f"file{i:02d}", parents=[root])
                                for i in range(7)])
    multi = build(["work"])
    first = await multi.list(account="work", limit=3)
    names = [r["name"] for r in first["results"]]
    page = first
    while "cursor" in page:
        page = await multi.list(cursor=page["cursor"], limit=3)
        names += [r["name"] for r in page["results"]]
    assert names == [f"file{i:02d}" for i in range(7)]


async def test_list_needs_an_account_when_several_are_connected(build):
    multi = build(["work", "home"])
    with pytest.raises(ValueError, match="account"):
        await multi.list()


async def test_list_refuses_a_non_folder(google, build):
    google.add_account("work", [FakeFile("t", "a.txt")])
    with pytest.raises(ReadRefused) as exc:
        await build(["work"]).list("work:t")
    assert exc.value.code == "not_a_folder"


async def test_shared_drives_per_account_with_error_isolation(google, build):
    google.add_account("work")
    google.add_account("home")
    google.add_drive("work", "sd1", "Salt Team")
    google.add_drive("work", "sd2", "Board")
    multi = build(["work", "home", "dead"])
    google.dead_grants.add("dead")
    result = await multi.shared_drives()
    assert result["accounts"]["work"] == [
        {"uid": "work:sd1", "name": "Salt Team"}, {"uid": "work:sd2", "name": "Board"}
    ]
    assert result["accounts"]["home"] == []
    assert result["errors"][0]["acct"] == "dead"


async def test_status_probes_each_account_and_isolates_failures(google, build):
    multi = build(["work", "off"])
    google.fail("off", 403, "accessNotConfigured")
    status = await multi.status()
    rows = {r["alias"]: r for r in status["accounts"]}
    assert status["count"] == 2 and status["healthy"] == 1
    assert rows["work"]["drive_user"] == "work@example.com"
    assert rows["off"]["code"] == DriveApiDisabled.code
    assert "csecret" not in dump(status) and "rt-work" not in dump(status)
    cached = await multi.status(probe=False)
    assert "ok" not in cached["accounts"][0]


async def test_expired_token_mid_flight_is_replayed_once(google, build):
    google.add_account("work", [FakeFile("w1", "x")])
    multi = build(["work"])
    google.fail("work", 401, "authError")
    result = await multi.search("")
    assert [r["id"] for r in result["results"]] == ["w1"]
    assert len(google.token_calls) == 2
