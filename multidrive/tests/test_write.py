"""THE WRITE TIER, stated as tests.

1. Only three requests besides GET and the OAuth POSTs can leave the process, and
   each is pinned by method, URL, query parameters and body shape.
2. An account writes only if its holder granted the write tier; everyone else is
   refused before a token is minted.
3. drive_replace, drive_upload and drive_doc_replace_text refuse to guess: a changed
   file, a different kind of file, a duplicate name or an unexpected count stops them
   with nothing sent.

These tests run against tests/conftest.py:FakeGoogle, not against Google.
"""

from __future__ import annotations

import hashlib
import json

import httpx
import pytest

from conftest import DOCX, FOLDER, GDOC, GSHEET, FakeFile, make_account, no_sleep, ts
from multidrive import config, server
from multidrive.aggregator import MultiDrive
from multidrive.credentials import CredentialManager
from multidrive.cursors import CursorStore
from multidrive.drive import DriveClient, ensure_writable
from multidrive.errors import (
    ApiError,
    ConfigError,
    Conflict,
    ForbiddenOperation,
    TooLarge,
    WriteDisabled,
    WriteNotEnabled,
    WriteRefused,
    WriteUncertain,
)
from multidrive.http import HttpClient, match_write_rule
from multidrive.scopes import can_write, validate_scopes
from multidrive.store import DELEGATED

UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"
DOCS = "https://docs.googleapis.com/v1/documents"
FIELDS = "id,name"


def md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def multipart(meta: dict, data: bytes = b"x", boundary: str = "b1") -> tuple[bytes, str]:
    body = (
        f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
        f"{json.dumps(meta)}\r\n--{boundary}\r\nContent-Type: text/plain\r\n\r\n"
    ).encode() + data + f"\r\n--{boundary}--\r\n".encode()
    return body, f"multipart/related; boundary={boundary}"


class _Recorder:
    def __init__(self):
        self.seen: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        return httpx.Response(200, json={})


def _raw_http() -> tuple[HttpClient, _Recorder]:
    recorder = _Recorder()
    return HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(recorder))), recorder


def tune(monkeypatch, **overrides) -> None:
    from multidrive import aggregator, drive
    from multidrive.config import Settings

    settings = Settings(**overrides)
    monkeypatch.setattr(aggregator, "SETTINGS", settings)
    monkeypatch.setattr(drive, "SETTINGS", settings)


@pytest.fixture
def local(tmp_path):
    """Write a local file and return its path."""

    def make(name: str, data: bytes) -> str:
        path = tmp_path / "local" / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(data)
        return str(path)

    return make


# --------------------------------------------------------------------------- #
# 1. the allow-list
# --------------------------------------------------------------------------- #

async def test_the_three_allowed_writes_pass_the_transport_hook():
    http, recorder = _raw_http()
    body, ctype = multipart({"name": "a.txt", "parents": ["folder1"]})
    await http.raw.post(
        UPLOAD, params={"uploadType": "multipart", "supportsAllDrives": "true",
                        "fields": FIELDS},
        content=body, headers={"Content-Type": ctype},
    )
    await http.raw.patch(
        f"{UPLOAD}/abc_DEF-123", params={"uploadType": "media", "supportsAllDrives": "true"},
        content=b"new bytes", headers={"Content-Type": DOCX},
    )
    await http.raw.post(
        f"{DOCS}/doc1:batchUpdate",
        json={"requests": [{"replaceAllText": {"containsText": {"text": "a"},
                                               "replaceText": "b"}}],
              "writeControl": {"requiredRevisionId": "r1"}},
    )
    assert [r.method for r in recorder.seen] == ["POST", "PATCH", "POST"]


@pytest.mark.parametrize(
    ("method", "url"),
    [
        ("DELETE", "https://www.googleapis.com/drive/v3/files/abc"),
        ("DELETE", "https://www.googleapis.com/drive/v3/files/trash"),
        ("DELETE", f"{UPLOAD}/abc?uploadType=media"),
        ("POST", "https://www.googleapis.com/drive/v3/files/abc/permissions"),
        ("POST", "https://www.googleapis.com/drive/v3/files/abc/copy"),
        ("PATCH", "https://www.googleapis.com/drive/v3/files/abc"),
        ("PATCH", "https://www.googleapis.com/drive/v3/files/abc/revisions/1"),
        ("PUT", f"{UPLOAD}/abc?uploadType=media"),
        ("POST", "https://www.googleapis.com/drive/v3/files"),
        ("POST", "https://docs.googleapis.com/v1/documents"),
        ("POST", f"{DOCS}/doc1:batchUpdate/../../x"),
        ("POST", "https://sheets.googleapis.com/v4/spreadsheets/s1:batchUpdate"),
        ("POST", "https://www.googleapis.com@evil.example/upload/drive/v3/files?uploadType=multipart"),
        ("PATCH", "https://evil.example/upload/drive/v3/files/abc?uploadType=media"),
        ("PATCH", "http://www.googleapis.com/upload/drive/v3/files/abc?uploadType=media"),
    ],
)
async def test_every_other_write_is_refused_and_never_sent(method, url):
    http, recorder = _raw_http()
    assert match_write_rule(method, url) is None
    with pytest.raises(ForbiddenOperation):
        await http.raw.request(method, url, content=b"x")
    with pytest.raises(ForbiddenOperation):
        await http.write_json(method, url, content=b"x")
    assert recorder.seen == []


@pytest.mark.parametrize(
    "params",
    [
        {"uploadType": "media", "addParents": "otherFolder"},
        {"uploadType": "media", "removeParents": "thisFolder"},
        {"uploadType": "media", "keepRevisionForever": "true"},
        {"uploadType": "media", "ocrLanguage": "en"},
        {"uploadType": "multipart"},
        {"uploadType": "resumable"},
        {"supportsAllDrives": "true"},
        {"uploadType": "media", "supportsAllDrives": "false"},
        [("uploadType", "media"), ("uploadType", "multipart")],
    ],
)
async def test_a_content_replace_cannot_carry_any_other_query_parameter(params):
    """files.update also moves files (addParents/removeParents); those can never ride along."""
    http, recorder = _raw_http()
    with pytest.raises(ForbiddenOperation):
        await http.raw.patch(f"{UPLOAD}/abc", params=params, content=b"x")
    with pytest.raises(ForbiddenOperation):
        await http.write_json("PATCH", f"{UPLOAD}/abc", params=params, content=b"x")
    assert recorder.seen == []


@pytest.mark.parametrize(
    "file_id", ["a/b", "a%2Fb", "..", "abc/permissions", "abc:copy", "a b", ""]
)
def test_a_crafted_file_id_cannot_reach_another_endpoint(file_id):
    assert match_write_rule("PATCH", f"{UPLOAD}/{file_id}?uploadType=media") is None
    assert match_write_rule("POST", f"{DOCS}/{file_id}:batchUpdate") is None


@pytest.mark.parametrize(
    "meta",
    [
        {"name": "a", "parents": ["f"], "trashed": True},
        {"name": "a", "parents": ["f"], "permissions": [{"role": "reader", "type": "anyone"}]},
        {"name": "a", "parents": ["f"], "copyRequiresWriterPermission": False},
        {"name": "a", "parents": ["f1", "f2"]},
        {"name": "a", "parents": []},
        {"name": "a"},
        {"name": "", "parents": ["f"]},
        {"parents": ["f"]},
    ],
)
async def test_a_create_whose_metadata_is_not_name_parent_type_is_refused(meta):
    http, recorder = _raw_http()
    body, ctype = multipart(meta)
    with pytest.raises(ForbiddenOperation):
        await http.raw.post(UPLOAD, params={"uploadType": "multipart"}, content=body,
                            headers={"Content-Type": ctype})
    assert recorder.seen == []


async def test_a_create_or_replace_with_the_wrong_body_kind_is_refused():
    http, recorder = _raw_http()
    with pytest.raises(ForbiddenOperation):  # create must be multipart with JSON metadata
        await http.raw.post(UPLOAD, params={"uploadType": "multipart"},
                            json={"name": "a", "parents": ["f"]})
    body, ctype = multipart({"name": "a", "parents": ["f"]})
    with pytest.raises(ForbiddenOperation):  # replace must be the bare file bytes
        await http.raw.patch(f"{UPLOAD}/abc", params={"uploadType": "media"}, content=body,
                             headers={"Content-Type": ctype})
    assert recorder.seen == []


@pytest.mark.parametrize(
    "body",
    [
        {"requests": [{"deleteContentRange": {"range": {"startIndex": 1, "endIndex": 9}}}]},
        {"requests": [{"insertText": {"location": {"index": 1}, "text": "x"}}]},
        {"requests": [{"replaceAllText": {}, "deleteContentRange": {}}]},
        {"requests": [{"replaceAllText": {}}, {"deleteNamedRange": {"name": "n"}}]},
        {"requests": []},
        {"requests": [{}]},
        {"requests": [{"replaceAllText": {}}], "writeControl": {"targetRevisionId": "r1"}},
        {"requests": [{"replaceAllText": {}}], "includeTabsContent": True},
        {},
        [],
    ],
)
async def test_a_docs_edit_that_is_not_a_plain_text_replacement_is_refused(body):
    http, recorder = _raw_http()
    with pytest.raises(ForbiddenOperation):
        await http.raw.post(f"{DOCS}/doc1:batchUpdate", json=body)
    assert recorder.seen == []


# --------------------------------------------------------------------------- #
# 2. the tier
# --------------------------------------------------------------------------- #

def test_the_write_scope_is_accepted_only_when_asked_for():
    drive = config.DRIVE_WRITE_SCOPE
    assert validate_scopes(drive, allow_write=True) == [drive]
    assert validate_scopes(f"{config.DRIVE_READONLY_SCOPE} {drive} openid", allow_write=True) == [
        drive
    ]
    assert validate_scopes(config.DRIVE_READONLY_SCOPE, allow_write=True) == [
        config.DRIVE_READONLY_SCOPE
    ]
    with pytest.raises(ConfigError):
        validate_scopes(drive)
    assert can_write([drive]) and not can_write([config.DRIVE_READONLY_SCOPE])


@pytest.mark.parametrize(
    "granted",
    [
        "https://www.googleapis.com/auth/drive.file",
        "https://www.googleapis.com/auth/drive.appdata",
        "https://www.googleapis.com/auth/drive.metadata",
        "https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/drive https://mail.google.com/",
        "https://www.googleapis.com/auth/documents",
        "",
    ],
)
def test_the_write_tier_still_refuses_every_other_scope(granted):
    with pytest.raises(ConfigError):
        validate_scopes(granted, allow_write=True)


def test_the_store_keeps_the_write_tier_only_when_the_caller_opts_in(store):
    with pytest.raises(ConfigError):
        store.add(make_account("work", write=True))
    assert store.list() == []
    saved = store.add(make_account("work", write=True), allow_write=True)
    assert saved.public()["write"] is True
    with pytest.raises(ConfigError):  # the tier cannot be raised through update()
        store.update("work", scopes=[config.DRIVE_WRITE_SCOPE])
    store.add(make_account("home"))
    assert store.get("home").public()["write"] is False


def test_a_service_account_connection_can_never_hold_the_write_tier(store):
    account = make_account("morgan", write=True)
    account.auth_type = DELEGATED
    with pytest.raises(ConfigError):
        store.add(account, allow_write=True)
    account.scopes = list(config.SCOPES)
    store.add(account)
    account.scopes = list(config.WRITE_SCOPES)  # even if the record were tampered with
    with pytest.raises(WriteNotEnabled):
        ensure_writable(account)
    assert account.public()["write"] is False


async def test_a_read_only_account_is_refused_before_a_token_is_minted(google, store, local):
    google.add_account("work", [FakeFile("f1", "plan.docx", DOCX, content=b"old")])
    store.add(make_account("work"))
    recorder = _Recorder()

    def handler(request):
        recorder(request)
        return google.handler(request)

    http = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    creds = CredentialManager(store, http, persist_cache=False)
    multi = MultiDrive(store, creds, http, CursorStore())
    path = local("plan.docx", b"new")
    with pytest.raises(WriteNotEnabled) as caught:
        await multi.replace("work:f1", path, ts(1))
    assert caught.value.as_dict()["remedy"] == "multidrive auth add --alias work --reauth --write"
    with pytest.raises(WriteNotEnabled):
        await multi.upload(path, account="work")
    with pytest.raises(WriteNotEnabled):
        await multi.doc_replace_text("work:f1", "a", "b", 1)
    client = DriveClient("work", creds, http)
    with pytest.raises(WriteNotEnabled):
        await client.replace_content("f1", DOCX, b"new")
    with pytest.raises(WriteNotEnabled):
        await client.create_file("a.txt", "rootwork", "text/plain", b"x")
    with pytest.raises(WriteNotEnabled):
        await client.doc_replace_text("f1", "a", "b", True, "r1")
    assert recorder.seen == [], "nothing, not even a token request, may be sent"
    assert google.writes == []


async def test_the_kill_switch_refuses_every_write(google, build, local, monkeypatch):
    google.add_account("work", [FakeFile("f1", "plan.docx", DOCX, content=b"old")])
    multi = build(["work"], write=("work",))
    tune(monkeypatch, write_enabled=False)
    with pytest.raises(WriteDisabled):
        await multi.replace("work:f1", local("plan.docx", b"new"), ts(1))
    assert google.writes == [] and google.token_calls == []


def test_the_kill_switch_reads_the_environment(monkeypatch):
    from multidrive.config import Settings

    for raw, expected in [("off", False), ("0", False), ("FALSE", False), ("no", False),
                          ("on", True), ("", True), ("1", True)]:
        monkeypatch.setenv("MULTIDRIVE_WRITE", raw)
        assert Settings().write_enabled is expected, raw
    monkeypatch.delenv("MULTIDRIVE_WRITE")
    assert Settings().write_enabled is True


async def test_a_write_account_whose_grant_grew_beyond_drive_is_refused(google, build):
    google.token_scope["work"] = (
        "https://www.googleapis.com/auth/drive https://mail.google.com/"
    )
    multi = build(["work"], write=("work",))
    row = (await multi.status())["accounts"][0]
    assert row["ok"] is False and "wider than its Drive write tier" in row["message"]
    assert google.requests == []


async def test_accounts_listing_shows_who_can_write(google, build):
    multi = build(["work", "home"], write=("work",))
    rows = {r["alias"]: r for r in (await multi.status(probe=False))["accounts"]}
    assert rows["work"]["write"] is True and rows["home"]["write"] is False


# --------------------------------------------------------------------------- #
# 3a. drive_replace
# --------------------------------------------------------------------------- #

async def test_replace_sends_the_new_bytes_and_backs_up_the_old(google, build, local, home):
    google.add_account("work", [FakeFile("f1", "Report.docx", DOCX, ts(3), content=b"old words")])
    multi = build(["work"], write=("work",))
    result = await multi.replace("work:f1", local("Report.docx", b"new words"), ts(3))

    assert google.files["work"]["f1"].content == b"new words"
    assert result["verified"] is True and result["md5Checksum"] == md5(b"new words")
    assert result["previous_modified"] == ts(3) and result["previous_md5"] == md5(b"old words")
    assert result["modified"] != ts(3) and result["uid"] == "work:f1"
    assert result["name"] == "Report.docx", "the name must not change"
    backup = result["backup_path"]
    assert str(home / "state" / "backups") in backup
    with open(backup, "rb") as handle:
        assert handle.read() == b"old words"

    assert len(google.writes) == 1
    sent = google.writes[0]
    assert (sent["method"], sent["path"]) == ("PATCH", "/files/f1")
    assert sent["params"]["uploadType"] == "media" and sent["params"]["supportsAllDrives"] == "true"
    assert set(sent["params"]) == {"uploadType", "supportsAllDrives", "fields"}
    assert sent["content_type"] == DOCX and sent["body"] == b"new words"
    assert google.files["work"]["f1"].parents == [google.root_id("work")], "it must not move"


async def test_replace_refuses_when_someone_changed_the_file(google, build, local):
    google.add_account("work", [FakeFile("f1", "Report.docx", DOCX, ts(5), content=b"morgan's edit",
                                         modified_by="morgan@example.com")])
    multi = build(["work"], write=("work",))
    with pytest.raises(Conflict) as caught:
        await multi.replace("work:f1", local("Report.docx", b"mine"), ts(3))
    assert "morgan@example.com" in str(caught.value) and "Nothing was written" in str(caught.value)
    assert google.writes == [] and google.files["work"]["f1"].content == b"morgan's edit"


async def test_replace_needs_the_modified_value_the_caller_read(google, build, local):
    google.add_account("work", [FakeFile("f1", "a.docx", DOCX, content=b"old")])
    multi = build(["work"], write=("work",))
    with pytest.raises(ValueError, match="expect_modified is required"):
        await multi.replace("work:f1", local("a.docx", b"new"), "  ")
    assert google.writes == []


@pytest.mark.parametrize(
    ("remote", "local_name", "code"),
    [
        (FakeFile("f1", "report.docx", DOCX, content=b"old"), "report.pdf", "type_mismatch"),
        (FakeFile("f1", "report.docx", DOCX, content=b"old"), "report", "type_mismatch"),
        (FakeFile("f1", "Notes", GDOC, exports={"text/plain": b"old"}), "Notes.docx",
         "google_native"),
        (FakeFile("f1", "Budget", GSHEET), "Budget.xlsx", "google_native"),
        (FakeFile("f1", "Stuff", FOLDER), "Stuff.docx", "folder"),
        (FakeFile("f1", "gone.docx", DOCX, content=b"old", trashed=True), "gone.docx", "trashed"),
        (FakeFile("f1", "locked.docx", DOCX, content=b"old", can_edit=False), "locked.docx",
         "no_edit_access"),
        (FakeFile("f1", "same.docx", DOCX, content=b"new"), "same.docx", "unchanged"),
    ],
)
async def test_replace_refuses_the_wrong_target(google, build, local, remote, local_name, code):
    google.add_account("work", [remote])
    multi = build(["work"], write=("work",))
    with pytest.raises(WriteRefused) as caught:
        await multi.replace("work:f1", local(local_name, b"new"), remote.modified)
    assert caught.value.code == code
    assert google.writes == []


async def test_replace_refuses_a_missing_empty_or_oversized_local_file(
    google, build, local, tmp_path, monkeypatch
):
    google.add_account("work", [FakeFile("f1", "a.docx", DOCX, content=b"old")])
    multi = build(["work"], write=("work",))
    with pytest.raises(WriteRefused) as missing:
        await multi.replace("work:f1", str(tmp_path / "nope.docx"), ts(1))
    assert missing.value.code == "local_file_missing"
    with pytest.raises(WriteRefused) as empty:
        await multi.replace("work:f1", local("a.docx", b""), ts(1))
    assert empty.value.code == "empty_file"
    tune(monkeypatch, max_upload_bytes=4)
    with pytest.raises(TooLarge):
        await multi.replace("work:f1", local("a.docx", b"12345"), ts(1))
    assert google.writes == [] and google.requests == []


async def test_the_connectors_own_secrets_are_never_sent(google, build, home, tmp_path,
                                                         monkeypatch):
    google.add_account("work", [FakeFile("f1", "master.key", "application/octet-stream",
                                         content=b"old")])
    multi = build(["work"], write=("work",))
    state = home / "state"
    (state / "master.key").write_bytes(b"secret key")
    gmail = tmp_path / "gmail-state"
    gmail.mkdir()
    (gmail / "accounts.enc").write_bytes(b"tokens")
    monkeypatch.setenv("MULTIGMAIL_HOME", str(gmail))
    for path in (state / "master.key", state / "accounts.enc", gmail / "accounts.enc"):
        with pytest.raises(WriteRefused) as caught:
            await multi.upload(str(path), account="work")
        assert caught.value.code == "protected_path", path
    with pytest.raises(WriteRefused) as caught:
        await multi.replace("work:f1", str(state / "master.key"), ts(1))
    assert caught.value.code == "protected_path"
    assert google.writes == [] and google.requests == []

    # A file the connector downloaded is the normal thing to edit and send back.
    downloads = state / "downloads"
    downloads.mkdir()
    (downloads / "notes.txt").write_bytes(b"edited")
    result = await multi.upload(str(downloads / "notes.txt"), account="work")
    assert result["verified"] is True


async def test_replace_stops_if_the_backup_does_not_match(google, build, local, monkeypatch):
    remote = FakeFile("f1", "a.docx", DOCX, content=b"old")
    google.add_account("work", [remote])
    multi = build(["work"], write=("work",))
    real = remote.as_api

    def lying(fields: str = ""):
        out = real(fields)
        if "md5Checksum" in out:
            out["md5Checksum"] = "0" * 32
        return out

    monkeypatch.setattr(remote, "as_api", lying)
    with pytest.raises(WriteRefused) as caught:
        await multi.replace("work:f1", local("a.docx", b"new"), ts(1))
    assert caught.value.code == "backup_failed" and google.writes == []


async def test_replace_can_skip_the_backup_when_told_to(google, build, local, home):
    google.add_account("work", [FakeFile("f1", "a.docx", DOCX, content=b"old")])
    multi = build(["work"], write=("work",))
    result = await multi.replace("work:f1", local("a.docx", b"new"), ts(1), backup=False)
    assert "backup_path" not in result and not (home / "state" / "backups").exists()
    assert google.files["work"]["f1"].content == b"new"


async def test_replace_works_on_a_shared_drive_file(google, build, local):
    google.add_account("work")
    google.add_drive("work", "sd1", "Team Drive")
    google.files["work"]["f1"] = FakeFile("f1", "Report.docx", DOCX, ts(2), parents=["sd1"],
                                          drive_id="sd1", content=b"old")
    multi = build(["work"], write=("work",))
    result = await multi.replace("work:f1", local("Report.docx", b"new"), ts(2))
    assert result["drive"] == "sd1" and result["verified"] is True


async def test_a_write_is_not_retried_when_the_outcome_is_unknown(google, build, local,
                                                                 monkeypatch):
    slept = no_sleep(monkeypatch)
    google.add_account("work", [FakeFile("f1", "a.docx", DOCX, content=b"old")])
    multi = build(["work"], write=("work",), max_retries=3)
    client = multi.client("work")
    google.fail("work", 503, times=1)
    with pytest.raises(WriteUncertain) as caught:
        await client.replace_content("f1", DOCX, b"new")
    assert caught.value.code == "write_uncertain" and "look at the file" in str(caught.value)
    assert len(google.writes) == 1 and slept == []


async def test_a_write_is_retried_when_google_only_throttled_it(google, build, monkeypatch):
    slept = no_sleep(monkeypatch)
    google.add_account("work", [FakeFile("f1", "a.docx", DOCX, content=b"old")])
    multi = build(["work"], write=("work",), max_retries=3)
    google.fail("work", 429, times=1)
    google.fail("work", 403, "userRateLimitExceeded", times=1)
    await multi.client("work").replace_content("f1", DOCX, b"new")
    assert len(google.writes) == 3 and len(slept) == 2
    assert google.files["work"]["f1"].content == b"new"


async def test_a_network_failure_during_a_write_is_reported_not_retried(store):
    store.add(make_account("work", write=True), allow_write=True)
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.method)
        if request.method == "POST":  # token
            return httpx.Response(200, json={"access_token": "at-work-1", "expires_in": 3600})
        raise httpx.ConnectError("connection reset")

    http = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=3)
    client = DriveClient("work", CredentialManager(store, http, persist_cache=False), http)
    with pytest.raises(WriteUncertain):
        await client.replace_content("f1", DOCX, b"new")
    assert calls == ["POST", "PATCH"], "one token request, one write, no retry"


async def test_a_write_replays_once_after_an_expired_token(google, build):
    google.add_account("work", [FakeFile("f1", "a.docx", DOCX, content=b"old")])
    multi = build(["work"], write=("work",))
    google.fail("work", 401, "authError", times=1)
    await multi.client("work").replace_content("f1", DOCX, b"new")
    assert len(google.writes) == 2 and len(google.token_calls) == 2
    assert google.files["work"]["f1"].content == b"new"


# --------------------------------------------------------------------------- #
# 3b. drive_upload
# --------------------------------------------------------------------------- #

async def test_upload_adds_a_new_file_to_a_folder(google, build, local):
    root = google.root_id("work")
    google.add_account("work", [FakeFile("fold", "DNV", FOLDER, parents=[root])])
    multi = build(["work"], write=("work",))
    result = await multi.upload(local("notes.md", b"# hello"), folder_uid="work:fold")

    created = google.files["work"][result["id"]]
    assert (created.name, created.parents, created.content) == ("notes.md", ["fold"], b"# hello")
    assert created.mime == "text/markdown"
    assert result["verified"] is True and result["bytes"] == 7 and result["acct"] == "work"
    sent = google.writes[0]
    assert (sent["method"], sent["path"]) == ("POST", "/files")
    assert set(sent["params"]) == {"uploadType", "supportsAllDrives", "fields"}
    assert sent["params"]["uploadType"] == "multipart"


async def test_upload_defaults_to_the_my_drive_root_and_takes_a_new_name(google, build, local):
    multi = build(["work"], write=("work",))
    result = await multi.upload(local("draft.txt", b"text"), account="work", name="Final.txt")
    created = google.files["work"][result["id"]]
    assert created.name == "Final.txt" and created.parents == [google.root_id("work")]


async def test_upload_never_overwrites_or_duplicates_a_name(google, build, local):
    root = google.root_id("work")
    google.add_account("work", [FakeFile("old", "notes.md", "text/markdown", parents=[root],
                                         content=b"theirs")])
    multi = build(["work"], write=("work",))
    with pytest.raises(WriteRefused) as caught:
        await multi.upload(local("notes.md", b"mine"), account="work")
    assert caught.value.code == "name_exists" and "work:old" in str(caught.value)
    assert google.writes == [] and google.files["work"]["old"].content == b"theirs"


async def test_upload_can_convert_to_a_google_doc(google, build, local):
    multi = build(["work"], write=("work",))
    result = await multi.upload(local("Minutes.docx", b"docx bytes"), account="work", convert=True)
    created = google.files["work"][result["id"]]
    assert created.mime == GDOC and created.name == "Minutes"
    assert result["converted_from"] == DOCX and "verified" not in result


@pytest.mark.parametrize(
    ("kwargs", "code"),
    [
        ({"folder_uid": "work:f1"}, "not_a_folder"),
        ({"folder_uid": "work:binned"}, "trashed"),
        ({"folder_uid": "work:locked"}, "no_edit_access"),
        ({"account": "work", "convert": True}, "cannot_convert"),
    ],
)
async def test_upload_refuses_the_wrong_destination(google, build, local, kwargs, code):
    google.add_account("work", [
        FakeFile("f1", "a.docx", DOCX, content=b"x"),
        FakeFile("binned", "Old", FOLDER, trashed=True),
        FakeFile("locked", "Shared", FOLDER, can_edit=False),
    ])
    multi = build(["work"], write=("work",))
    with pytest.raises(WriteRefused) as caught:
        await multi.upload(local("photo.png", b"png"), **kwargs)
    assert caught.value.code == code and google.writes == []


async def test_upload_rejects_a_bad_name_and_an_unknown_account(google, build, local):
    multi = build(["work", "home"], write=("work",))
    with pytest.raises(ValueError, match="printable"):
        await multi.upload(local("a.txt", b"x"), account="work", name="bad\nname")
    with pytest.raises(ValueError, match="pass `account`"):
        await multi.upload(local("a.txt", b"x"))
    assert google.writes == []


# --------------------------------------------------------------------------- #
# 3c. drive_doc_replace_text
# --------------------------------------------------------------------------- #

def _doc(text: str, **kwargs) -> FakeFile:
    return FakeFile("d1", "Briefing", GDOC, exports={"text/plain": text.encode()}, **kwargs)


async def test_doc_replace_text_changes_exactly_the_expected_places(google, build):
    google.add_account("work", [_doc("Approved January 2019.\r\nSee January 2019 minutes.")])
    multi = build(["work"], write=("work",))
    result = await multi.doc_replace_text("work:d1", "January 2019", "May 31, 2021", 2)

    assert google.files["work"]["d1"].exports["text/plain"] == (
        b"Approved May 31, 2021.\r\nSee May 31, 2021 minutes."
    )
    assert result == {"uid": "work:d1", "acct": "work", "name": "Briefing",
                      "link": "https://drive.google.com/file/d/d1/view",
                      "occurrences_changed": 2, "expected": 2, "verified": True}
    sent = google.writes[0]
    assert sent["path"] == "/documents/d1:batchUpdate" and sent["params"] == {}
    assert sent["json"] == {
        "requests": [{"replaceAllText": {
            "containsText": {"text": "January 2019", "matchCase": True},
            "replaceText": "May 31, 2021"}}],
        "writeControl": {"requiredRevisionId": "r1"},
    }


async def test_doc_replace_text_refuses_an_unexpected_count(google, build):
    google.add_account("work", [_doc("one fish, two fish, red fish")])
    multi = build(["work"], write=("work",))
    with pytest.raises(WriteRefused) as caught:
        await multi.doc_replace_text("work:d1", "fish", "bird", 1)
    assert caught.value.code == "count_mismatch" and "3 time(s), not 1" in str(caught.value)
    with pytest.raises(WriteRefused):
        await multi.doc_replace_text("work:d1", "whale", "bird", 1)
    assert google.writes == [] and google.doc_reads == []


async def test_doc_replace_text_can_ignore_case(google, build):
    google.add_account("work", [_doc("Port and port and PORT")])
    multi = build(["work"], write=("work",))
    with pytest.raises(WriteRefused):
        await multi.doc_replace_text("work:d1", "port", "Authority", 3)
    result = await multi.doc_replace_text("work:d1", "port", "Authority", 3, match_case=False)
    assert result["occurrences_changed"] == 3
    after = google.files["work"]["d1"].exports["text/plain"]
    assert after == b"Authority and Authority and Authority"


@pytest.mark.parametrize(
    ("find", "replace", "count", "message"),
    [
        ("", "x", 1, "must not be empty"),
        ("a\nb", "x", 1, "cannot span paragraphs"),
        ("same", "same", 1, "same text"),
        ("a", "b", 0, "1 or more"),
    ],
)
async def test_doc_replace_text_rejects_bad_arguments(google, build, find, replace, count,
                                                     message):
    google.add_account("work", [_doc("a same")])
    multi = build(["work"], write=("work",))
    with pytest.raises(ValueError, match=message):
        await multi.doc_replace_text("work:d1", find, replace, count)
    assert google.writes == [] and google.requests == []


async def test_doc_replace_text_is_for_google_docs_only(google, build):
    google.add_account("work", [FakeFile("w1", "Report.docx", DOCX, content=b"word bytes"),
                                _doc("text", trashed=True)])
    multi = build(["work"], write=("work",))
    with pytest.raises(WriteRefused) as word:
        await multi.doc_replace_text("work:w1", "a", "b", 1)
    assert word.value.code == "not_a_google_doc" and "drive_replace" in str(word.value)
    with pytest.raises(WriteRefused) as binned:
        await multi.doc_replace_text("work:d1", "text", "b", 1)
    assert binned.value.code == "trashed" and google.writes == []


async def test_a_docs_edit_fails_if_the_document_moved_on(google, build):
    google.add_account("work", [_doc("alpha")])
    multi = build(["work"], write=("work",))
    with pytest.raises(ApiError) as caught:
        await multi.client("work").doc_replace_text("d1", "alpha", "beta", True, "r0")
    assert caught.value.status == 400
    assert google.files["work"]["d1"].exports["text/plain"] == b"alpha"


async def test_a_disabled_docs_api_is_explained(google, build):
    google.add_account("work", [_doc("alpha")])
    google.docs_disabled.add("work")
    multi = build(["work"], write=("work",))
    result = None
    try:
        await multi.doc_replace_text("work:d1", "alpha", "beta", 1)
    except ApiError as exc:
        result = exc
    assert result is not None and result.code == "docs_api_disabled"
    assert "docs.googleapis.com?project=123456789012" in str(result)
    assert google.writes == []


# --------------------------------------------------------------------------- #
# the MCP tools and the CLI
# --------------------------------------------------------------------------- #

@pytest.fixture
def wired(google, store, monkeypatch):
    def attach(aliases: list[str], write: tuple[str, ...] = ()) -> MultiDrive:
        for alias in aliases:
            writable = alias in write
            store.add(make_account(alias, write=writable), overwrite=True, allow_write=writable)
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


async def test_the_write_tools_return_structured_errors(google, wired, local):
    google.add_account("work", [FakeFile("f1", "a.docx", DOCX, ts(2), content=b"old")])
    google.add_account("home", [FakeFile("h1", "b.docx", DOCX, ts(2), content=b"old")])
    wired(["work", "home"], write=("work",))
    path = local("a.docx", b"new")

    denied = await server.drive_replace("home:h1", path, ts(2))
    assert denied["ok"] is False and denied["code"] == "write_not_enabled"
    assert denied["remedy"] == "multidrive auth add --alias home --reauth --write"
    stale = await server.drive_replace("work:f1", path, ts(1))
    assert stale["code"] == "conflict"
    clash = await server.drive_upload(local("other.docx", b"x"), account="work", name="a.docx")
    assert clash["code"] == "name_exists"
    wrong = await server.drive_doc_replace_text("work:f1", "a", "b", 1)
    assert wrong["code"] == "not_a_google_doc"
    assert google.writes == []

    done = await server.drive_replace("work:f1", path, ts(2))
    assert done["verified"] is True and google.files["work"]["f1"].content == b"new"


def _fake_flow(monkeypatch, granted: str) -> dict:
    from multidrive import cli
    from multidrive.oauth import TokenResponse

    requested: dict = {}

    def flow(client_id, client_secret, scopes, **kwargs):
        requested["scopes"] = scopes
        return TokenResponse("at", 0, "rt-work", scope=granted)

    async def email(_token):
        return "work@example.com"

    monkeypatch.setattr(cli, "run_installed_app_flow", flow)
    monkeypatch.setattr(cli, "_profile_email", email)
    monkeypatch.setattr(cli, "configured_client", lambda _email: ("cid", "csecret"))
    return requested


def test_auth_add_write_asks_for_the_drive_scope_and_saves_the_write_tier(
    home, monkeypatch, capsys
):
    from multidrive import cli
    from multidrive.store import AccountStore

    drive = config.DRIVE_WRITE_SCOPE
    requested = _fake_flow(monkeypatch, f"{drive} openid email")
    assert cli.main(["auth", "add", "--alias", "work", "--email", "work@example.com",
                     "--write"]) == 0
    assert requested["scopes"] == [drive]
    stored = AccountStore().get("work")
    assert stored.scopes == [drive] and stored.public()["write"] is True
    assert "read and WRITE" in capsys.readouterr().out

    # Re-running without --write puts the account back on the read only tier.
    _fake_flow(monkeypatch, config.DRIVE_READONLY_SCOPE)
    assert cli.main(["auth", "add", "--alias", "work", "--reauth"]) == 0
    assert AccountStore().get("work").scopes == [config.DRIVE_READONLY_SCOPE]


def test_a_delegated_alias_becomes_an_oauth_write_account_when_its_holder_signs_in(
    home, monkeypatch
):
    """`auth add --reauth --write` over a service-account alias replaces that connection."""
    from multidrive import cli
    from multidrive.store import OAUTH, Account, AccountStore

    AccountStore().add(Account(
        alias="work", email="work@example.com", auth_type=DELEGATED,
        service_account_file="C:/keys/sa.json", subject="work@example.com",
    ))
    requested = _fake_flow(monkeypatch, config.DRIVE_WRITE_SCOPE)
    assert cli.main(["auth", "add", "--alias", "work", "--reauth", "--write"]) == 0
    assert requested["scopes"] == [config.DRIVE_WRITE_SCOPE]
    stored = AccountStore().get("work")
    assert stored.auth_type == OAUTH and stored.scopes == [config.DRIVE_WRITE_SCOPE]
    assert stored.service_account_file is None and stored.subject is None
    assert stored.refresh_token == "rt-work" and stored.public()["write"] is True
    ensure_writable(stored)


def test_auth_add_without_write_still_refuses_a_drive_grant(home, monkeypatch, capsys):
    from multidrive import cli
    from multidrive.store import AccountStore

    _fake_flow(monkeypatch, config.DRIVE_WRITE_SCOPE)
    assert cli.main(["auth", "add", "--alias", "work", "--email", "work@example.com"]) == 2
    assert "Google granted:" in capsys.readouterr().err
    assert AccountStore().list() == []


def test_auth_add_write_fails_if_google_did_not_grant_it(home, monkeypatch, capsys):
    from multidrive import cli
    from multidrive.store import AccountStore

    _fake_flow(monkeypatch, config.DRIVE_READONLY_SCOPE)
    assert cli.main(["auth", "add", "--alias", "work", "--email", "work@example.com",
                     "--write"]) == 2
    assert "did not grant Drive write access" in capsys.readouterr().err
    assert AccountStore().list() == []
