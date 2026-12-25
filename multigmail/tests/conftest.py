"""A fake Google backend wired in at the httpx transport layer.

Tests drive the real client, credential, and merge code paths -- only the network
is replaced -- so refresh, 401 replay, retry and pagination are genuinely covered.
"""

from __future__ import annotations

import base64
import json
import os
from dataclasses import dataclass, field
from email import message_from_bytes
from email.policy import default as default_policy

import httpx
import pytest

from multigmail import config
from multigmail.credentials import CredentialManager
from multigmail.cursors import CursorStore
from multigmail.http import HttpClient
from multigmail.store import OAUTH, Account, AccountStore

TOKEN_URL = "https://oauth2.googleapis.com/token"
GMAIL_ROOT = "https://gmail.googleapis.com/gmail/v1/users/me"
PEOPLE_ROOT = "https://people.googleapis.com/v1"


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


def b64(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")


@dataclass
class FakeMessage:
    id: str
    internal_date: int
    sender: str = "someone@example.com"
    subject: str = "hello"
    thread_id: str | None = None
    labels: list[str] = field(default_factory=lambda: ["INBOX"])
    body: str = "body text"
    attachments: list[dict] = field(default_factory=list)
    message_id_header: str | None = None
    references: str | None = None

    def payload(self) -> dict:
        parts = [
            {
                "mimeType": "text/plain",
                "filename": "",
                "body": {"data": b64(self.body), "size": len(self.body)},
            }
        ]
        for att in self.attachments:
            parts.append(
                {
                    "mimeType": att.get("mime", "application/pdf"),
                    "filename": att["name"],
                    "body": {"attachmentId": att["id"], "size": att.get("size", 10)},
                }
            )
        headers = [
            {"name": "From", "value": self.sender},
            {"name": "To", "value": "me@example.com"},
            {"name": "Subject", "value": self.subject},
        ]
        if self.message_id_header:
            headers.append({"name": "Message-ID", "value": self.message_id_header})
        if self.references:
            headers.append({"name": "References", "value": self.references})
        return {"mimeType": "multipart/mixed", "headers": headers, "parts": parts}

    def as_api(self, fmt: str) -> dict:
        out = {
            "id": self.id,
            "threadId": self.thread_id or self.id,
            "internalDate": str(self.internal_date),
            "labelIds": list(self.labels),
            "snippet": self.body[:40],
            "sizeEstimate": 1000,
        }
        if fmt == "metadata":
            # Real Gmail: headers only -- no parts, no body data, no attachment
            # descriptors. Returning the full payload here once hid a search bug.
            full = self.payload()
            out["payload"] = {"mimeType": full["mimeType"], "headers": full["headers"]}
        elif fmt != "minimal":
            out["payload"] = self.payload()
        if fmt == "raw":
            out["raw"] = b64(f"Subject: {self.subject}\r\n\r\n{self.body}")
        return out


class FakeGoogle:
    """Configurable stand-in for the token endpoint and the Gmail API."""

    def __init__(self):
        self.mailboxes: dict[str, list[FakeMessage]] = {}
        self.labels: dict[str, list[dict]] = {}
        self.token_calls: list[str] = []
        self.gmail_calls: list[str] = []
        self.dead_grants: set[str] = set()
        self.page_size_cap = 100
        # alias -> number of upcoming responses to answer with a given status
        # entries are a status, or (status, reason) for Google's errors[].reason
        self.force_status: dict[str, list[int | tuple[int, str]]] = {}
        # message id -> status to answer every messages.get for that id with
        self.fail_ids: dict[str, int] = {}
        # format= of every messages.get, in order
        self.formats: list[str] = []
        self.expire_after: dict[str, int] = {}
        self._token_seq = 0
        # alias -> draft id -> {"id", "message": {"id", "threadId", "raw"}}
        self.drafts: dict[str, dict[str, dict]] = {}
        # (method, alias, path) for every Gmail call, reads and writes alike
        self.requests: list[tuple[str, str, str]] = []
        self._draft_seq = 0
        # manage tier: alias -> filters, and (method, alias, path, json body) of writes
        self.filters: dict[str, list[dict]] = {}
        self.writes: list[tuple[str, str, str, dict]] = []
        self._seq = 0
        # send tier: (alias, draft id) of every drafts.send that went through
        self.sent: list[tuple[str, str]] = []
        # contacts tier: alias -> People API persons, and (method, alias, path, params)
        # of every People call
        self.contacts: dict[str, list[dict]] = {}
        self.people_calls: list[tuple[str, str, str, dict]] = []

    # -- setup helpers -------------------------------------------------------
    def add_mailbox(self, alias: str, messages: list[FakeMessage]) -> None:
        self.mailboxes[alias] = sorted(messages, key=lambda m: -m.internal_date)
        self.labels.setdefault(
            alias, [{"id": "INBOX", "name": "INBOX", "type": "system"}]
        )

    # -- transport -----------------------------------------------------------
    def handler(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.startswith(TOKEN_URL):
            return self._token(request)
        if url.startswith(PEOPLE_ROOT):
            return self._people(request)
        return self._gmail(request)

    def _people(self, request: httpx.Request) -> httpx.Response:
        alias = self._alias_of(request)
        path = str(request.url).removeprefix(PEOPLE_ROOT).split("?")[0]
        params = dict(request.url.params)
        self.people_calls.append((request.method, alias, path, params))
        # Like the real API: searchContacts is a GET that requires a readMask.
        if request.method != "GET" or path != "/people:searchContacts":
            return httpx.Response(404, json={"error": {"message": f"no fake for {path}"}})
        if "readMask" not in params or "query" not in params:
            return httpx.Response(400, json={"error": {"message": "query and readMask required"}})
        needle = params["query"].lower()
        persons = [p for p in self.contacts.get(alias, []) if needle in json.dumps(p).lower()]
        size = int(params.get("pageSize", 10))
        return httpx.Response(200, json={"results": [{"person": p} for p in persons[:size]]})

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handler)

    def _token(self, request: httpx.Request) -> httpx.Response:
        form = dict(httpx.QueryParams(request.content.decode()))
        grant = form.get("grant_type")
        if grant == "refresh_token":
            refresh = form.get("refresh_token", "")
            alias = refresh.replace("rt-", "")
        else:  # jwt-bearer
            alias = "delegated"
        self.token_calls.append(alias)
        if alias in self.dead_grants:
            return httpx.Response(
                400,
                json={"error": "invalid_grant", "error_description": "Token has been revoked."},
            )
        self._token_seq += 1
        return httpx.Response(
            200,
            json={
                "access_token": f"at-{alias}-{self._token_seq}",
                "expires_in": self.expire_after.get(alias, 3600),
                "token_type": "Bearer",
            },
        )

    def _alias_of(self, request: httpx.Request) -> str:
        token = request.headers.get("Authorization", "").removeprefix("Bearer ")
        parts = token.split("-")
        return parts[1] if len(parts) > 2 else token

    def _gmail(self, request: httpx.Request) -> httpx.Response:
        alias = self._alias_of(request)
        path = str(request.url).removeprefix(GMAIL_ROOT).split("?")[0]
        self.gmail_calls.append(f"{alias}{path}")
        self.requests.append((request.method, alias, path))
        # Tripwire: the only send endpoint the connector may reach is drafts.send.
        if path.rstrip("/").endswith("send"):
            assert (request.method, path) == ("POST", "/drafts/send"), (
                f"send endpoint called: {request.method} {path}"
            )

        forced = self.force_status.get(alias)
        if forced:
            status = forced.pop(0)
            reason = None
            if isinstance(status, tuple):
                status, reason = status
            if status:
                err: dict = {"code": status, "message": f"forced {status}"}
                if reason:
                    err["errors"] = [{"reason": reason, "domain": "usageLimits"}]
                return httpx.Response(status, json={"error": err})

        params = request.url.params
        messages = self.mailboxes.get(alias, [])

        if path.startswith("/settings/") or (
            request.method != "GET" and not path.startswith("/drafts")
        ):
            return self._manage(request, alias, path)

        if path == "/profile":
            return httpx.Response(
                200,
                json={
                    "emailAddress": f"{alias}@example.com",
                    "messagesTotal": len(messages),
                    "historyId": "1",
                },
            )
        if path == "/labels":
            return httpx.Response(200, json={"labels": self.labels.get(alias, [])})
        if path == "/drafts" or path.startswith("/drafts/"):
            return self._drafts(request, alias, path)
        if path == "/messages":
            return self._list(messages, params, "messages")
        if path == "/threads":
            threads = self._threads(messages)
            return self._list(
                [FakeMessage(id=t, internal_date=d) for t, d in threads], params, "threads"
            )
        if path.startswith("/messages/") and "/attachments/" in path:
            return httpx.Response(200, json={"size": 3, "data": b64("pdf")})
        if path.startswith("/messages/"):
            wanted = path.split("/")[2]
            self.formats.append(params.get("format", "full"))
            if wanted in self.fail_ids:
                status = self.fail_ids[wanted]
                return httpx.Response(status, json={"error": {"message": f"forced {status}"}})
            for msg in messages:
                if msg.id == wanted:
                    return httpx.Response(200, json=msg.as_api(params.get("format", "full")))
            return httpx.Response(404, json={"error": {"message": "Not Found"}})
        if path.startswith("/threads/"):
            wanted = path.split("/")[2]
            members = [m for m in messages if (m.thread_id or m.id) == wanted]
            if not members:
                return httpx.Response(404, json={"error": {"message": "Not Found"}})
            members.sort(key=lambda m: m.internal_date)
            return httpx.Response(
                200,
                json={
                    "id": wanted,
                    "messages": [m.as_api(params.get("format", "full")) for m in members],
                },
            )
        return httpx.Response(404, json={"error": {"message": f"unhandled {path}"}})

    # -- manage tier: labels, modify, filters ---------------------------------
    def _manage(self, request: httpx.Request, alias: str, path: str) -> httpx.Response:
        body = json.loads(request.content) if request.content else {}
        if request.method != "GET":
            self.writes.append((request.method, alias, path, body))
        self._seq += 1
        if path == "/labels" and request.method == "POST":
            label = {"id": f"Label_{self._seq}", "name": body["name"], "type": "user"}
            self.labels.setdefault(alias, []).append(label)
            return httpx.Response(200, json=label)
        if path == "/messages/batchModify":
            return httpx.Response(204)
        if path.endswith("/modify"):
            return httpx.Response(200, json={"id": path.split("/")[2]})
        if path == "/settings/filters" and request.method == "GET":
            return httpx.Response(200, json={"filter": self.filters.get(alias, [])})
        if path == "/settings/filters" and request.method == "POST":
            created = {"id": f"f{self._seq}", **body}
            self.filters.setdefault(alias, []).append(created)
            return httpx.Response(200, json=created)
        if path.startswith("/settings/filters/") and request.method == "DELETE":
            return httpx.Response(204)
        return httpx.Response(405, json={"error": {"message": f"unhandled {path}"}})

    # -- drafts --------------------------------------------------------------
    def draft_email(self, alias: str, draft_id: str):
        """Parsed EmailMessage of a stored draft, for assertions."""
        raw = self.drafts[alias][draft_id]["message"]["raw"]
        data = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
        return message_from_bytes(data, policy=default_policy)

    def _store_draft(self, alias: str, draft_id: str, message: dict) -> dict:
        self._draft_seq += 1
        msg_id = f"dm{self._draft_seq}"
        thread_id = message.get("threadId") or msg_id
        self.drafts.setdefault(alias, {})[draft_id] = {
            "id": draft_id,
            "message": {"id": msg_id, "threadId": thread_id, "raw": message["raw"]},
        }
        return {
            "id": draft_id,
            "message": {"id": msg_id, "threadId": thread_id, "labelIds": ["DRAFT"]},
        }

    def _drafts(self, request: httpx.Request, alias: str, path: str) -> httpx.Response:
        mine = self.drafts.setdefault(alias, {})
        parts = path.strip("/").split("/")
        if parts == ["drafts", "send"] and request.method == "POST":
            draft_id = json.loads(request.content).get("id")
            if draft_id not in mine:
                return httpx.Response(
                    404, json={"error": {"message": "Requested entity not found"}}
                )
            record = mine.pop(draft_id)["message"]
            self.sent.append((alias, draft_id))
            return httpx.Response(
                200, json={"id": record["id"], "threadId": record["threadId"],
                           "labelIds": ["SENT"]}
            )
        if len(parts) == 1 and request.method == "POST":
            self._draft_seq += 1
            draft_id = f"r{self._draft_seq}"
            message = json.loads(request.content)["message"]
            return httpx.Response(200, json=self._store_draft(alias, draft_id, message))
        if len(parts) == 1 and request.method == "GET":
            listed = [
                {"id": d["id"], "message": {"id": d["message"]["id"],
                                            "threadId": d["message"]["threadId"]}}
                for d in mine.values()
            ]
            return httpx.Response(200, json={"drafts": listed, "resultSizeEstimate": len(mine)})
        if len(parts) == 2 and parts[1] in mine:
            draft_id = parts[1]
            if request.method == "PUT":
                body = json.loads(request.content)
                assert body.get("id") == draft_id
                return httpx.Response(
                    200, json=self._store_draft(alias, draft_id, body["message"])
                )
            if request.method == "GET":
                record = mine[draft_id]["message"]
                email = self.draft_email(alias, draft_id)
                headers = [{"name": k, "value": str(v)} for k, v in email.items()]
                return httpx.Response(
                    200,
                    json={
                        "id": draft_id,
                        "message": {
                            "id": record["id"],
                            "threadId": record["threadId"],
                            "payload": {"headers": headers},
                        },
                    },
                )
        if len(parts) == 2:
            return httpx.Response(404, json={"error": {"message": "Requested entity not found"}})
        return httpx.Response(405, json={"error": {"message": f"unhandled {request.method}"}})

    def _threads(self, messages: list[FakeMessage]) -> list[tuple[str, int]]:
        latest: dict[str, int] = {}
        for msg in messages:
            key = msg.thread_id or msg.id
            latest[key] = max(latest.get(key, 0), msg.internal_date)
        return sorted(latest.items(), key=lambda kv: -kv[1])

    def _list(self, items: list[FakeMessage], params, key: str) -> httpx.Response:
        query = params.get("q")
        if query:
            needle = query.split(":")[-1].strip('"').lower()
            items = [m for m in items if needle in (m.subject + m.sender).lower()]
        size = min(int(params.get("maxResults", 50)), self.page_size_cap)
        offset = int(params.get("pageToken") or 0)
        page = items[offset : offset + size]
        body = {key: [{"id": m.id, "threadId": m.thread_id or m.id} for m in page]}
        if offset + size < len(items):
            body["nextPageToken"] = str(offset + size)
        return httpx.Response(200, json=body)


@pytest.fixture
def google() -> FakeGoogle:
    return FakeGoogle()


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("MULTIGMAIL_HOME", str(tmp_path / "state"))
    monkeypatch.delenv("MULTIGMAIL_MASTER_KEY", raising=False)
    monkeypatch.delenv("MULTIGMAIL_PASSPHRASE", raising=False)
    return tmp_path


@pytest.fixture
def store(home) -> AccountStore:
    return AccountStore()


def make_account(alias: str, drafts: bool = False, manage: bool = False) -> Account:
    scopes = (
        config.MANAGE_SCOPES if manage else config.DRAFT_SCOPES if drafts
        else config.READONLY_SCOPES
    )
    return Account(
        alias=alias,
        email=f"{alias}@example.com",
        auth_type=OAUTH,
        scopes=list(scopes),
        client_id="cid",
        client_secret="csecret",
        refresh_token=f"rt-{alias}",
    )


@pytest.fixture
def build(google, store):
    """Return a factory that wires a MultiGmail over the fake backend."""
    from multigmail.aggregator import MultiGmail

    created: list[HttpClient] = []

    def factory(aliases: list[str], persist_cache: bool = False) -> MultiGmail:
        for alias in aliases:
            store.add(make_account(alias), overwrite=True)
        http = HttpClient(httpx.AsyncClient(transport=google.transport()), max_retries=2)
        created.append(http)
        creds = CredentialManager(store, http, persist_cache=persist_cache)
        return MultiGmail(store, creds, http, CursorStore())

    yield factory
