"""READ ONLY BY DEFAULT, stated as tests.

1. No non GET request can reach Drive through the read path: the Drive client guard,
   the HttpClient read API and the httpx transport hook each refuse it before
   anything is sent.
2. Unless a caller opts in, no scope other than drive.readonly is requested,
   accepted, stored or used.
3. The write surface is exactly the three known operations (see tests/test_write.py
   for how they behave), and nothing anywhere deletes, trashes, shares, copies,
   moves or renames.

multidrive was strictly read only before 0.2.0. Sections 1 and 2 date from then;
section 3 and the source scan pin the narrow write surface that 0.2.0 added.
"""

from __future__ import annotations

import inspect
import re
from pathlib import Path

import httpx
import pytest

import multidrive
from conftest import make_account
from multidrive import config, server
from multidrive.drive import DriveClient, _guard
from multidrive.errors import ConfigError, ForbiddenOperation
from multidrive.http import HttpClient
from multidrive.oauth import build_auth_url
from multidrive.scopes import validate_scopes

PACKAGE = Path(multidrive.__file__).parent
WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE", "post", "HEAD", "OPTIONS"]
WRITE_WORDS = frozenset({
    "create", "update", "delete", "remove", "share", "unshare", "trash", "untrash", "copy",
    "move", "permission", "permissions", "upload", "rename", "write", "empty", "modify",
    "insert", "patch", "put", "post", "grant", "revoke", "transfer", "set",
})
# The whole write surface. Anything beyond these names fails the tests below.
WRITE_TOOLS = frozenset({"drive_upload", "drive_replace", "drive_doc_replace_text"})
WRITE_CLIENT_METHODS = frozenset({"create_file", "replace_content", "doc_replace_text"})
# Verbs that must never appear in a tool, a tool parameter or a client method.
DESTRUCTIVE_WORDS = frozenset({
    "delete", "remove", "share", "unshare", "trash", "untrash", "copy", "move",
    "permission", "permissions", "rename", "empty", "grant", "revoke", "transfer",
})


def _destructive_tokens(identifier: str) -> set[str]:
    return set(re.split(r"[_\W]+", identifier.lower())) & DESTRUCTIVE_WORDS


def _write_tokens(identifier: str) -> set[str]:
    """Verb-level tokens of an identifier (`drive_shared_drives` -> no hit; `drive_share` hits)."""
    return set(re.split(r"[_\W]+", identifier.lower())) & WRITE_WORDS


# --------------------------------------------------------------------------- #
# 1. only GET can be sent
# --------------------------------------------------------------------------- #

class _Recorder:
    def __init__(self):
        self.seen: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        return httpx.Response(200, json={})


@pytest.mark.parametrize("method", WRITE_METHODS)
def test_drive_guard_refuses_every_non_get_method(method):
    with pytest.raises(ForbiddenOperation):
        _guard(method, "https://www.googleapis.com/drive/v3/files/abc")


@pytest.mark.parametrize(
    "url",
    [
        "https://www.googleapis.com/upload/drive/v3/files",
        "https://www.googleapis.com/gmail/v1/users/me/messages",
        "https://docs.googleapis.com/v1/documents/abc",
        "http://www.googleapis.com/drive/v3/files",
        "https://evil.example.com/drive/v3/files",
    ],
)
def test_drive_guard_refuses_urls_outside_drive_v3(url):
    with pytest.raises(ForbiddenOperation):
        _guard("GET", url)


def test_drive_guard_allows_get_on_drive_v3():
    _guard("GET", "https://www.googleapis.com/drive/v3/files/abc")
    _guard("GET", "https://www.googleapis.com/drive/v3/files/abc/export")


@pytest.mark.parametrize("method", WRITE_METHODS)
async def test_drive_client_raises_before_minting_a_token_or_sending(method, google, store):
    store.add(make_account("work"))
    recorder = _Recorder()
    http = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(recorder)))
    from multidrive.credentials import CredentialManager

    client = DriveClient("work", CredentialManager(store, http, persist_cache=False), http)
    with pytest.raises(ForbiddenOperation):
        await client._get("/files/abc", method=method)
    with pytest.raises(ForbiddenOperation):
        async with client._stream("/files/abc", method=method):
            pass
    assert recorder.seen == [], "nothing, not even a token request, may be sent"


@pytest.mark.parametrize("method", WRITE_METHODS)
async def test_http_client_has_no_way_to_send_a_non_get(method):
    recorder = _Recorder()
    http = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(recorder)))
    url = "https://www.googleapis.com/drive/v3/files"
    with pytest.raises(ForbiddenOperation):
        await http.request_json(method, url)
    with pytest.raises(ForbiddenOperation):
        await http.open(method, url)
    with pytest.raises(ForbiddenOperation):
        async with http.stream(method, url):
            pass
    assert recorder.seen == []


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
@pytest.mark.parametrize(
    "url",
    [
        "https://www.googleapis.com/drive/v3/files",
        "https://www.googleapis.com/drive/v3/files/abc/permissions",
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=media",
        "https://oauth2.googleapis.com/token/../elsewhere",
    ],
)
async def test_transport_hook_blocks_raw_client_writes(method, url):
    """Even code that bypassed the wrappers and used HttpClient.raw cannot write."""
    recorder = _Recorder()
    http = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(recorder)))
    with pytest.raises(ForbiddenOperation):
        await http.raw.request(method, url, json={"name": "x"})
    assert recorder.seen == []


async def test_transport_hook_allows_only_the_oauth_token_and_revoke_posts():
    recorder = _Recorder()
    http = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(recorder)))
    await http.raw.post(config.TOKEN_URI, data={"grant_type": "refresh_token"})
    await http.raw.post(config.REVOKE_URI, data={"token": "t"})
    await http.raw.get("https://www.googleapis.com/drive/v3/about")
    assert [r.method for r in recorder.seen] == ["POST", "POST", "GET"]


def test_package_source_keeps_writes_inside_the_allow_list():
    """Raw .post/.put/.patch/.delete calls exist only in oauth.py, toward token/revoke.

    Drive and Docs writes are built in drive.py and sent through HttpClient.write_json,
    so the upload endpoint is named only in config.py, http.py and drive.py. No source
    line names an endpoint or parameter that deletes, trashes, shares, copies or moves.
    """
    offenders = []
    for path in sorted(PACKAGE.rglob("*.py")):
        text = path.read_text(encoding="utf-8")
        for lineno, line in enumerate(text.splitlines(), 1):
            http_write = re.search(r"\.(post|put|patch|delete)\(", line)
            if http_write and "cursors.put(" not in line and path.name != "oauth.py":
                offenders.append(f"{path.name}:{lineno}: {line.strip()}")
            if re.search(r"upload/drive|uploadType", line) and path.name not in {
                "config.py", "http.py", "drive.py"
            }:
                offenders.append(f"{path.name}:{lineno}: {line.strip()}")
            # Endpoints and parameters that destroy, share, copy or move. (The lookbehind
            # spares the myaccount.google.com/permissions help link in oauth.py.)
            if re.search(
                r"emptyTrash|}/(permissions|copy)\b|(?<!google\.com)/permissions|/trash\b|addParents|"
                r"removeParents|['\"]trashed['\"]\s*:\s*True|DELETE",
                line,
            ):
                offenders.append(f"{path.name}:{lineno}: {line.strip()}")
    oauth_src = (PACKAGE / "oauth.py").read_text(encoding="utf-8")
    targets = re.findall(r"\.post\(\s*([^,\n]+)", oauth_src)
    assert targets and set(t.strip() for t in targets) <= {
        "config.TOKEN_URI", "config.REVOKE_URI"
    }, targets
    assert not offenders, "write surface found:\n" + "\n".join(offenders)


def test_drive_client_write_surface_is_exactly_the_known_methods():
    public = [name for name, _ in inspect.getmembers(DriveClient) if not name.startswith("_")]
    assert public, "DriveClient has no public methods?"
    writers = {n for n in public if _write_tokens(n) or n in WRITE_CLIENT_METHODS}
    assert writers == WRITE_CLIENT_METHODS, writers
    assert not [n for n in public if _destructive_tokens(n)], public


# --------------------------------------------------------------------------- #
# 2. drive.readonly and nothing else
# --------------------------------------------------------------------------- #

def test_only_drive_readonly_is_configured():
    assert config.SCOPES == ("https://www.googleapis.com/auth/drive.readonly",)
    assert config.ALLOWED_SCOPES == frozenset(config.SCOPES)


@pytest.mark.parametrize(
    "granted",
    [
        "https://www.googleapis.com/auth/drive",
        "https://www.googleapis.com/auth/drive.file",
        "https://www.googleapis.com/auth/drive.appdata",
        "https://www.googleapis.com/auth/drive.metadata",
        "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive",
        "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/drive.readonly https://mail.google.com/",
        "",
        "openid email",
    ],
)
def test_any_scope_beyond_drive_readonly_is_rejected(granted):
    with pytest.raises(ConfigError):
        validate_scopes(granted)


def test_identity_scopes_google_echoes_back_are_ignored():
    granted = (
        "openid email profile https://www.googleapis.com/auth/userinfo.email "
        "https://www.googleapis.com/auth/userinfo.profile "
        "https://www.googleapis.com/auth/drive.readonly"
    )
    assert validate_scopes(granted) == [config.DRIVE_READONLY_SCOPE]


def test_store_refuses_an_account_with_a_write_scope(store):
    account = make_account("work")
    account.scopes = ["https://www.googleapis.com/auth/drive"]
    with pytest.raises(ConfigError):
        store.add(account)
    assert store.list() == []
    store.add(make_account("work"))
    with pytest.raises(ConfigError):
        store.update("work", scopes=["https://www.googleapis.com/auth/drive.file"])


def test_auth_url_requests_exactly_drive_readonly_without_merging_old_grants():
    import urllib.parse

    url = build_auth_url("cid", "http://127.0.0.1:9/", list(config.SCOPES), "st", "ch")
    params = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(url).query))
    assert params["scope"] == config.DRIVE_READONLY_SCOPE
    assert params["include_granted_scopes"] == "false"


async def test_a_refreshed_grant_wider_than_readonly_is_refused(google, build):
    google.token_scope["work"] = "https://www.googleapis.com/auth/drive"
    multi = build(["work"])
    result = await multi.status()
    row = result["accounts"][0]
    assert row["ok"] is False and "wider than drive.readonly" in row["message"]
    assert google.requests == [], "no Drive call may be made with a wide grant"


# --------------------------------------------------------------------------- #
# 3. tool surface
# --------------------------------------------------------------------------- #

async def test_the_write_tools_are_exactly_the_known_three_and_none_is_destructive():
    tools = await server.mcp.list_tools()
    assert tools
    writers = set()
    for tool in tools:
        name = tool.name.lower()
        assert not _destructive_tokens(name), tool.name
        schema = getattr(tool, "input_schema", None) or getattr(tool, "inputSchema", None)
        params = set((schema or {}).get("properties", {}))
        assert not {p for p in params if _destructive_tokens(p)}, params
        if name in WRITE_TOOLS:
            writers.add(name)
            assert tool.description.startswith("WRITE."), tool.name
        else:
            # Every other tool is a read: no write verb in its name or parameters.
            assert not _write_tokens(name), tool.name
            assert not {p for p in params if _write_tokens(p)}, params
    assert writers == WRITE_TOOLS


def test_server_instructions_state_the_contract():
    assert "never deletes, trashes, shares, copies, moves or renames" in server.INSTRUCTIONS
    assert "Writing is off for an account until its holder turns it on" in server.INSTRUCTIONS


@pytest.mark.parametrize(
    "name", ["drive_share", "drive_create_file", "drive_trash", "drive_copy", "add_permission"]
)
def test_the_tool_name_check_really_catches_write_verbs(name):
    assert _write_tokens(name)
