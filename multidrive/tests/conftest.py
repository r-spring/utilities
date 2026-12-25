"""A fake Google backend wired in at the httpx transport layer.

Tests drive the real client, credential, merge and extraction code paths; only the
network is replaced, so refresh, 401 replay, retry, paging and read-only guards are
genuinely covered.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass, field

import httpx
import pytest

from multidrive import config
from multidrive.credentials import CredentialManager
from multidrive.cursors import CursorStore
from multidrive.http import HttpClient
from multidrive.store import OAUTH, Account, AccountStore

TOKEN_URL = "https://oauth2.googleapis.com/token"
DRIVE_ROOT = "https://www.googleapis.com/drive/v3"
UPLOAD_ROOT = "https://www.googleapis.com/upload/drive/v3"
DOCS_ROOT = "https://docs.googleapis.com/v1"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
FOLDER = "application/vnd.google-apps.folder"
GDOC = "application/vnd.google-apps.document"
GSHEET = "application/vnd.google-apps.spreadsheet"
GSLIDES = "application/vnd.google-apps.presentation"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def assert_private_file(path):
    if os.name != "nt":
        assert path.stat().st_mode & 0o777 == 0o600
        return
    import ntsecuritycon
    import win32api
    import win32con
    import win32security
    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    try:
        owner = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
    finally:
        token.Close()
    security = win32security.GetFileSecurity(str(path), win32security.DACL_SECURITY_INFORMATION)
    assert security.GetSecurityDescriptorControl()[0] & win32security.SE_DACL_PROTECTED
    acl = security.GetSecurityDescriptorDacl()
    assert acl is not None
    expected = {win32security.ConvertSidToStringSid(owner), "S-1-5-18"}
    allowed = set()
    for index in range(acl.GetAceCount()):
        header, mask, sid = acl.GetAce(index)
        assert header[0] == win32security.ACCESS_ALLOWED_ACE_TYPE
        assert mask & ntsecuritycon.FILE_GENERIC_READ
        allowed.add(win32security.ConvertSidToStringSid(sid))
    assert allowed == expected


def ts(day: int, hour: int = 0) -> str:
    """Deterministic RFC 3339 modifiedTime, in the exact shape Drive returns."""
    return f"2026-01-{day:02d}T{hour:02d}:00:00.000Z"


@dataclass
class FakeFile:
    id: str
    name: str
    mime: str = "text/plain"
    modified: str = field(default_factory=lambda: ts(1))
    parents: list[str] = field(default_factory=list)
    drive_id: str | None = None
    content: bytes = b""
    exports: dict[str, bytes] = field(default_factory=dict)
    owners: list[str] = field(default_factory=lambda: ["owner@example.com"])
    trashed: bool = False
    shortcut_target: str | None = None
    rev: int = 1
    can_edit: bool = True
    modified_by: str | None = None

    def as_api(self, fields: str = "") -> dict:
        """The file as Drive returns it. Write-era fields appear only when asked for."""
        out = self._base()
        native = self.mime.startswith("application/vnd.google-apps.")
        if "md5Checksum" in fields and not native:
            out["md5Checksum"] = hashlib.md5(self.content).hexdigest()
        if "headRevisionId" in fields and not native:
            out["headRevisionId"] = f"rev{self.rev}"
        if "capabilities" in fields:
            out["capabilities"] = {"canEdit": self.can_edit, "canAddChildren": self.can_edit}
        if "lastModifyingUser" in fields and self.modified_by:
            out["lastModifyingUser"] = {"emailAddress": self.modified_by}
        return out

    def _base(self) -> dict:
        out: dict = {
            "id": self.id,
            "name": self.name,
            "mimeType": self.mime,
            "modifiedTime": self.modified,
            "owners": [{"emailAddress": o, "displayName": o.split("@")[0]} for o in self.owners],
            "webViewLink": f"https://drive.google.com/file/d/{self.id}/view",
            "trashed": self.trashed,
        }
        if self.parents:
            out["parents"] = list(self.parents)
        if self.drive_id:
            out["driveId"] = self.drive_id
        if not self.mime.startswith("application/vnd.google-apps."):
            out["size"] = str(len(self.content))
        if self.shortcut_target:
            out["shortcutDetails"] = {"targetId": self.shortcut_target, "targetMimeType": GDOC}
        return out


_LITERAL = r"'((?:[^'\\]|\\.)*)'"


def _unescape(value: str) -> str:
    return re.sub(r"\\(.)", r"\1", value)


class FakeGoogle:
    """Configurable stand-in for the token endpoint and the Drive v3 API."""

    def __init__(self):
        self.files: dict[str, dict[str, FakeFile]] = {}
        self.drives: dict[str, list[dict]] = {}
        self.token_calls: list[str] = []
        self.dead_grants: set[str] = set()
        self.token_scope: dict[str, str] = {}
        # alias -> upcoming forced responses: (status, reason or None, headers)
        self.force: dict[str, list[tuple[int, str | None, dict]]] = {}
        # (method, alias, path, params) for every Drive call
        self.requests: list[tuple[str, str, str, dict]] = []
        self.expire_after: dict[str, int] = {}
        self._token_seq = 0
        # Every write that reached Google (upload endpoint or Docs batchUpdate).
        self.writes: list[dict] = []
        self.doc_reads: list[tuple[str, str]] = []
        self.docs_disabled: set[str] = set()
        self._new_seq = 0

    # -- setup helpers -------------------------------------------------------
    def add_account(self, alias: str, files: list[FakeFile] | None = None) -> None:
        bucket = self.files.setdefault(alias, {})
        root = f"root{alias}"
        bucket.setdefault(root, FakeFile(root, "My Drive", FOLDER, ts(1)))
        for item in files or []:
            if not item.parents and not item.drive_id and item.id != root:
                item.parents = [root]
            bucket[item.id] = item

    def root_id(self, alias: str) -> str:
        return f"root{alias}"

    def add_drive(self, alias: str, drive_id: str, name: str) -> None:
        self.drives.setdefault(alias, []).append({"id": drive_id, "name": name})
        self.files.setdefault(alias, {})[drive_id] = FakeFile(
            drive_id, "Drive", FOLDER, ts(1), drive_id=drive_id
        )

    def fail(self, alias: str, status: int, reason: str | None = None, times: int = 1,
             headers: dict | None = None) -> None:
        self.force.setdefault(alias, []).extend([(status, reason, headers or {})] * times)

    def calls(self, alias: str | None = None, path: str | None = None) -> list:
        return [r for r in self.requests
                if (alias is None or r[1] == alias) and (path is None or r[2] == path)]

    # -- transport -----------------------------------------------------------
    def handler(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.startswith(TOKEN_URL):
            return self._token(request)
        if url.startswith(UPLOAD_ROOT):
            return self._upload(request)
        if url.startswith(DOCS_ROOT):
            return self._docs(request)
        if url.startswith(DRIVE_ROOT):
            return self._drive(request)
        return httpx.Response(404, json={"error": {"message": f"unknown host {url}"}})

    # -- writes --------------------------------------------------------------
    @staticmethod
    def _multipart(request: httpx.Request) -> tuple[dict, bytes, str]:
        boundary = request.headers["content-type"].split("boundary=")[1].strip('"')
        parts = request.content.split(b"--" + boundary.encode())
        _, _, meta = parts[1].partition(b"\r\n\r\n")
        head, _, content = parts[2].partition(b"\r\n\r\n")
        media_type = head.decode().split("Content-Type:")[1].strip()
        return json.loads(meta), content.removesuffix(b"\r\n"), media_type

    def _upload(self, request: httpx.Request) -> httpx.Response:
        """files.create (POST, multipart) and files.update content (PATCH, media) only."""
        alias = self._alias_of(request)
        path = request.url.path.removeprefix("/upload/drive/v3")
        self.writes.append({
            "method": request.method, "alias": alias, "path": path,
            "params": dict(request.url.params),
            "content_type": request.headers.get("content-type", ""),
            "body": request.content,
        })
        forced = self.force.get(alias)
        if forced:
            status, reason, headers = forced.pop(0)
            return self._error(status, reason, headers=headers)
        files = self.files.setdefault(alias, {})
        if request.method == "POST" and path == "/files":
            meta, content, media_type = self._multipart(request)
            self._new_seq += 1
            file_id = f"new{self._new_seq}"
            parent = meta["parents"][0]
            mime = meta.get("mimeType") or media_type
            native = mime.startswith("application/vnd.google-apps.")
            holder = files.get(parent)
            files[file_id] = FakeFile(
                file_id, meta["name"], mime, ts(28), parents=[parent],
                drive_id=holder.drive_id if holder else None,
                content=b"" if native else content,
                exports={"text/plain": content} if native else {},
            )
            return httpx.Response(200, json=files[file_id].as_api("md5Checksum,headRevisionId"))
        match = re.fullmatch(r"/files/([^/]+)", path)
        if request.method == "PATCH" and match:
            item = files.get(match.group(1))
            if item is None:
                return self._error(404, "notFound", f"File not found: {match.group(1)}.")
            item.content = request.content
            item.rev += 1
            item.modified = ts(28, item.rev)
            return httpx.Response(200, json=item.as_api("md5Checksum,headRevisionId"))
        # Tripwire: no other write may ever reach Google.
        raise AssertionError(f"unexpected write reached Google: {request.method} {request.url}")

    def _docs(self, request: httpx.Request) -> httpx.Response:
        """documents.get and documents.batchUpdate (replaceAllText) only."""
        alias = self._alias_of(request)
        path = request.url.path.removeprefix("/v1")
        match = re.fullmatch(r"/documents/([^/:]+)(:batchUpdate)?", path)
        assert match, f"unexpected Docs call: {request.method} {request.url}"
        doc_id, update = match.groups()
        if request.method == "POST":
            assert update, f"unexpected Docs write: {request.url}"
            self.writes.append({
                "method": "POST", "alias": alias, "path": path,
                "params": dict(request.url.params), "json": json.loads(request.content),
            })
        else:
            assert request.method == "GET" and not update, f"unexpected Docs call: {request.url}"
            self.doc_reads.append((alias, doc_id))
        if alias in self.docs_disabled:
            return self._error(
                403, "accessNotConfigured",
                "Google Docs API has not been used in project 123456789012 before or it "
                "is disabled.",
            )
        item = self.files.get(alias, {}).get(doc_id)
        if item is None:
            return self._error(404, "notFound", "Requested entity was not found.")
        if item.mime != GDOC:
            return self._error(400, "failedPrecondition",
                               "This operation is not supported for this document")
        if request.method == "GET":
            return httpx.Response(200, json={
                "documentId": doc_id, "revisionId": f"r{item.rev}", "title": item.name,
            })
        forced = self.force.get(alias)
        if forced:
            status, reason, headers = forced.pop(0)
            return self._error(status, reason, headers=headers)
        body = self.writes[-1]["json"]
        if body.get("writeControl", {}).get("requiredRevisionId") != f"r{item.rev}":
            return self._error(400, "failedPrecondition",
                               "The required revision ID does not match the latest revision.")
        text = item.exports.get("text/plain", b"").decode()
        replies = []
        for req in body["requests"]:
            spec = req["replaceAllText"]
            flags = 0 if spec["containsText"].get("matchCase") else re.IGNORECASE
            text, count = re.subn(
                re.escape(spec["containsText"]["text"]),
                lambda _m, new=spec["replaceText"]: new,
                text,
                flags=flags,
            )
            replies.append({"replaceAllText": {"occurrencesChanged": count}})
        item.exports["text/plain"] = text.encode()
        item.rev += 1
        return httpx.Response(200, json={"documentId": doc_id, "replies": replies})

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handler)

    def _token(self, request: httpx.Request) -> httpx.Response:
        form = dict(httpx.QueryParams(request.content.decode()))
        alias = form.get("refresh_token", "").replace("rt-", "")
        self.token_calls.append(alias)
        if alias in self.dead_grants:
            return httpx.Response(
                400,
                json={"error": "invalid_grant", "error_description": "Token has been revoked."},
            )
        self._token_seq += 1
        body = {
            "access_token": f"at-{alias}-{self._token_seq}",
            "expires_in": self.expire_after.get(alias, 3600),
            "token_type": "Bearer",
        }
        if alias in self.token_scope:
            body["scope"] = self.token_scope[alias]
        return httpx.Response(200, json=body)

    @staticmethod
    def _alias_of(request: httpx.Request) -> str:
        token = request.headers.get("Authorization", "").removeprefix("Bearer ")
        parts = token.split("-")
        return parts[1] if len(parts) > 2 else token

    @staticmethod
    def _error(status: int, reason: str | None, message: str | None = None,
               headers: dict | None = None) -> httpx.Response:
        err: dict = {"code": status, "message": message or f"forced {status} {reason or ''}"}
        if reason:
            err["errors"] = [{"domain": "global", "reason": reason, "message": err["message"]}]
        return httpx.Response(status, json={"error": err}, headers=headers or {})

    def _drive(self, request: httpx.Request) -> httpx.Response:
        # Tripwire: nothing may ever write to Drive.
        assert request.method == "GET", f"non GET reached Drive: {request.method} {request.url}"
        alias = self._alias_of(request)
        path = request.url.path.removeprefix("/drive/v3")
        params = dict(request.url.params)
        self.requests.append((request.method, alias, path, params))

        forced = self.force.get(alias)
        if forced:
            status, reason, headers = forced.pop(0)
            if status == 403 and reason == "accessNotConfigured":
                return self._error(
                    403, reason,
                    "Google Drive API has not been used in project 123456789012 before or it "
                    "is disabled.", headers,
                )
            return self._error(status, reason, headers=headers)

        files = self.files.get(alias, {})
        if path == "/about":
            return httpx.Response(200, json={
                "user": {"emailAddress": f"{alias}@example.com", "displayName": alias},
                "storageQuota": {"usage": "1234", "limit": "999999"},
            })
        if path == "/drives":
            return self._page(self.drives.get(alias, []), params, "drives")
        if path.startswith("/drives/"):
            wanted = path.split("/")[2]
            for drive in self.drives.get(alias, []):
                if drive["id"] == wanted:
                    return httpx.Response(200, json=drive)
            return self._error(404, "notFound", "Shared drive not found")
        if path == "/files":
            return self._list(alias, files, params)
        match = re.fullmatch(r"/files/([^/]+)(/export)?", path)
        if match:
            file_id, export = match.groups()
            if file_id == "root":
                file_id = self.root_id(alias)
            item = files.get(file_id)
            if item is None:
                return self._error(404, "notFound", f"File not found: {file_id}.")
            if export:
                wanted = params.get("mimeType")
                if wanted not in item.exports:
                    return self._error(400, "badRequest", f"cannot export as {wanted}")
                return httpx.Response(200, content=item.exports[wanted])
            if params.get("alt") == "media":
                if item.mime.startswith("application/vnd.google-apps."):
                    return self._error(403, "fileNotDownloadable", "Use Export")
                return httpx.Response(200, content=item.content)
            return httpx.Response(200, json=item.as_api(params.get("fields", "")))
        return self._error(404, None, f"unhandled {path}")

    def _list(self, alias: str, files: dict[str, FakeFile], params: dict) -> httpx.Response:
        q = params.get("q", "")
        items = [f for f in files.values()
                 if f.id != self.root_id(alias) and f.id != f.drive_id]
        if "trashed = false" in q:
            items = [f for f in items if not f.trashed]
        for needle in re.findall(r"fullText contains " + _LITERAL, q):
            needle = _unescape(needle).lower()
            items = [f for f in items if needle in (f.name + f.content.decode(
                "utf-8", "ignore") + b"".join(f.exports.values()).decode("utf-8", "ignore")
            ).lower()]
        for needle in re.findall(r"name contains " + _LITERAL, q):
            items = [f for f in items if _unescape(needle).lower() in f.name.lower()]
        for exact in re.findall(r"name = " + _LITERAL, q):
            items = [f for f in items if f.name == _unescape(exact)]
        for mime in re.findall(r"mimeType = " + _LITERAL, q):
            items = [f for f in items if f.mime == _unescape(mime)]
        for parent in re.findall(_LITERAL + r" in parents", q):
            items = [f for f in items if _unescape(parent) in f.parents]
        for after in re.findall(r"modifiedTime > " + _LITERAL, q):
            items = [f for f in items if f.modified[:19] > after[:19]]
        if params.get("corpora") == "drive":
            items = [f for f in items if f.drive_id == params.get("driveId")]
        elif params.get("corpora") != "allDrives":
            items = [f for f in items if not f.drive_id]
        order = params.get("orderBy")
        if order and "fullText" in q:
            return self._error(
                400, "invalid",
                "Sorting is not supported for queries with fullText terms. Results are "
                "always in descending relevance order.",
            )
        if order == "modifiedTime desc":
            items.sort(key=lambda f: f.modified, reverse=True)
        elif order == "folder,name":
            items.sort(key=lambda f: (f.mime != FOLDER, f.name.lower()))
        else:  # "relevance": deliberately not chronological
            items.sort(key=lambda f: f.name)
        return self._page([f.as_api() for f in items], params, "files")

    @staticmethod
    def _page(items: list[dict], params: dict, key: str) -> httpx.Response:
        size = int(params.get("pageSize", 100))
        offset = int(params.get("pageToken") or 0)
        body: dict = {key: items[offset: offset + size]}
        if offset + size < len(items):
            body["nextPageToken"] = str(offset + size)
        return httpx.Response(200, json=body)


@pytest.fixture
def google() -> FakeGoogle:
    return FakeGoogle()


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("MULTIDRIVE_HOME", str(tmp_path / "state"))
    for name in ("MULTIDRIVE_MASTER_KEY", "MULTIDRIVE_PASSPHRASE", "MULTIGMAIL_HOME",
                 "MULTIGMAIL_MASTER_KEY", "MULTIGMAIL_PASSPHRASE"):
        monkeypatch.delenv(name, raising=False)
    return tmp_path


@pytest.fixture
def store(home) -> AccountStore:
    return AccountStore()


def make_account(alias: str, write: bool = False) -> Account:
    return Account(
        alias=alias,
        email=f"{alias}@example.com",
        auth_type=OAUTH,
        scopes=list(config.WRITE_SCOPES if write else config.SCOPES),
        client_id="123456789012-abc.apps.googleusercontent.com",
        client_secret="csecret",
        refresh_token=f"rt-{alias}",
    )


def no_sleep(monkeypatch) -> list[float]:
    slept: list[float] = []

    async def fake(delay):
        slept.append(delay)

    monkeypatch.setattr("multidrive.http.asyncio.sleep", fake)
    return slept


@pytest.fixture
def build(google, store):
    """Return a factory that wires a MultiDrive over the fake backend."""
    from multidrive.aggregator import MultiDrive

    def factory(aliases: list[str], max_retries: int = 2, retry_budget: float = 60.0,
                write: tuple[str, ...] = ()):
        """`write` names the aliases whose holder granted the write tier."""
        for alias in aliases:
            writable = alias in write
            store.add(make_account(alias, write=writable), overwrite=True, allow_write=writable)
            if alias not in google.files:
                google.add_account(alias)
        http = HttpClient(
            httpx.AsyncClient(transport=google.transport()),
            max_retries=max_retries,
            retry_budget=retry_budget,
        )
        creds = CredentialManager(store, http, persist_cache=False)
        return MultiDrive(store, creds, http, CursorStore())

    return factory


def dump(obj) -> str:
    return json.dumps(obj, default=str)
