"""MCP server exposing every connected Google Drive through one set of tools.

Tool contract notes:
* `accounts` is optional on the fan-out tools; omit it to hit every connected account.
* File handles are opaque `uid` strings (`alias:fileId`); pass them straight back.
* Tools return structured `{ok:false, code, message}` instead of raising, so one dead
  account never costs the caller the other results.
* Seven tools read. Three write (drive_upload, drive_replace, drive_doc_replace_text)
  and work only for an account whose holder turned the write tier on; every other
  account answers `write_not_enabled`.
* No tool deletes, trashes, shares, copies, moves or renames anything in Drive, or
  changes permissions. drive_download writes only to the local disk.
"""

from __future__ import annotations

import asyncio
import functools
from pathlib import Path
from typing import Any

from . import __version__, config
from .aggregator import MultiDrive
from .credentials import CredentialManager
from .cursors import CursorStore
from .errors import MultiDriveError
from .http import HttpClient
from .store import AccountStore

try:  # mcp >= 2
    from mcp.server.mcpserver import MCPServer as _Server
except ImportError:  # mcp 1.x
    from mcp.server.fastmcp import FastMCP as _Server  # type: ignore[no-redef]


INSTRUCTIONS = """Access to several Google Drive accounts at once: read for all, write for some.

drive_search runs one query across every connected account (My Drive plus shared
drives) and returns a single list, newest modified first. Plain words become a
full text search; Drive query syntax (name contains 'x', mimeType = '...',
modifiedTime > '2026-01-01', 'FOLDER_ID' in parents) is passed through. Filter with
`mime` (doc, sheet, slides, pdf, folder, or a full mime type) and `modified_after`
(2026-01-31 or 7d). Page with the returned `cursor`.

Use a result `uid` with drive_get (metadata and folder path), drive_read (text of
Docs, Slides, Sheets, PDFs and text files) or drive_download (saves a local copy).
Browse with drive_list and drive_shared_drives.

Writing is off for an account until its holder turns it on in a terminal
(`multidrive auth add --alias NAME --reauth --write`); drive_accounts shows
`write: true` for those. The write tools are:
- drive_upload: add a local file to a folder as a NEW file. It never overwrites.
- drive_replace: give an existing stored file (Word, Excel, PDF, text) new content
  from a local file. Read it first with drive_get, pass that `modified` value as
  expect_modified, and the call is refused if anyone changed the file since. The
  previous content is saved locally first.
- drive_doc_replace_text: replace exact text in a Google Doc, with the number of
  places you expect to change.
To change a Word file: drive_get, drive_download, edit the local copy, drive_replace.
This connector never deletes, trashes, shares, copies, moves or renames anything in
Drive, and never changes permissions. Before any write, tell the person which file
and which account, and write only what they asked for.
"""


class Runtime:
    """Lazily built singletons shared by every tool call in the process."""

    def __init__(self):
        self._lock = asyncio.Lock()
        self.http: HttpClient | None = None
        self.multi: MultiDrive | None = None

    async def get(self) -> MultiDrive:
        if self.multi is None:
            async with self._lock:
                if self.multi is None:
                    store = AccountStore()
                    self.http = HttpClient()
                    creds = CredentialManager(store, self.http)
                    self.multi = MultiDrive(store, creds, self.http, CursorStore())
        return self.multi

    async def aclose(self) -> None:
        if self.http:
            await self.http.aclose()


RUNTIME = Runtime()


def tool_errors(fn):
    """Turn exceptions into structured payloads the caller can reason about."""

    @functools.wraps(fn)
    async def wrapper(*args, **kwargs) -> dict[str, Any]:
        try:
            return await fn(*args, **kwargs)
        except MultiDriveError as exc:
            return {"ok": False, **exc.as_dict()}
        except ValueError as exc:
            return {"ok": False, "code": "bad_request", "message": str(exc)}
        except Exception as exc:
            return {"ok": False, "code": exc.__class__.__name__, "message": str(exc)}

    return wrapper


def _build_server():
    """mcp 2.x accepts `version`; the 1.x FastMCP constructor does not."""
    try:
        return _Server("multidrive", instructions=INSTRUCTIONS, version=__version__)
    except TypeError:
        return _Server("multidrive", instructions=INSTRUCTIONS)


mcp = _build_server()


@mcp.tool(
    name="drive_accounts",
    description=(
        "List every connected Google Drive account with health status. Use this first "
        "to learn the aliases accepted by the other tools. probe=false gives a fast "
        "cached listing that does not call Google."
    ),
)
@tool_errors
async def drive_accounts(probe: bool = True) -> dict:
    multi = await RUNTIME.get()
    return await multi.status(probe=probe)


@mcp.tool(
    name="drive_search",
    description=(
        "Search every connected Drive at once; one merged list, newest modified first. "
        "Plain words run a full text search; Drive q syntax passes through. Trashed "
        "files are always excluded. shared_drives=true includes shared drives. `mime` "
        "accepts doc/sheet/slides/pdf/folder or a full mime type; modified_after accepts "
        "2026-01-31 or 7d. Pass the returned `cursor` back for the next page."
    ),
)
@tool_errors
async def drive_search(
    query: str = "",
    accounts: list[str] | None = None,
    shared_drives: bool = True,
    mime: str | None = None,
    modified_after: str | None = None,
    limit: int = 25,
    cursor: str | None = None,
) -> dict:
    multi = await RUNTIME.get()
    return await multi.search(
        query=query or None,
        accounts=accounts,
        shared_drives=shared_drives,
        mime=mime,
        modified_after=modified_after,
        limit=limit,
        cursor=cursor,
    )


@mcp.tool(
    name="drive_get",
    description=(
        "Full metadata for one file or folder (`uid` from drive_search/drive_list), "
        "including a best effort folder path."
    ),
)
@tool_errors
async def drive_get(uid: str) -> dict:
    multi = await RUNTIME.get()
    return await multi.get(uid)


@mcp.tool(
    name="drive_read",
    description=(
        "Return a file's text. Google Docs and Slides export as plain text, Google "
        "Sheets render every tab as CSV-like text, PDFs are text-extracted, text files "
        "are decoded. Other binaries return code 'binary': use drive_download."
    ),
)
@tool_errors
async def drive_read(uid: str, max_chars: int = 20_000) -> dict:
    multi = await RUNTIME.get()
    return await multi.read(uid, max_chars=max_chars)


@mcp.tool(
    name="drive_download",
    description=(
        "Save a local copy of a file and return its path. Google Docs/Slides/Drawings "
        "export to PDF, Google Sheets to xlsx. Default folder is MULTIDRIVE_HOME/"
        "downloads. Writes only to the local disk, never to Drive."
    ),
)
@tool_errors
async def drive_download(uid: str, dest_dir: str | None = None) -> dict:
    multi = await RUNTIME.get()
    return await multi.download(uid, dest_dir=dest_dir)


@mcp.tool(
    name="drive_list",
    description=(
        "List a folder's children, folders first. folder_uid is a folder uid, or a "
        "shared drive uid from drive_shared_drives. Omit it to list an account's My "
        "Drive root (pass `account` when several are connected). Page with `cursor`."
    ),
)
@tool_errors
async def drive_list(
    folder_uid: str | None = None,
    account: str | None = None,
    limit: int = 100,
    cursor: str | None = None,
) -> dict:
    multi = await RUNTIME.get()
    return await multi.list(folder_uid=folder_uid, account=account, limit=limit, cursor=cursor)


@mcp.tool(
    name="drive_shared_drives",
    description="List the shared drives each account can see; each has a uid for drive_list.",
)
@tool_errors
async def drive_shared_drives(accounts: list[str] | None = None) -> dict:
    multi = await RUNTIME.get()
    return await multi.shared_drives(accounts)


@mcp.tool(
    name="drive_replace",
    description=(
        "WRITE. Give an existing stored file (Word, Excel, PDF, text; not a Google Doc) "
        "the content of a local file of the same kind. Its name, folder and sharing stay "
        "as they are. expect_modified must be the `modified` value drive_get returned "
        "when you read the file: if anyone changed it since, nothing is written and the "
        "code is 'conflict'. The previous content is saved under MULTIDRIVE_HOME/backups "
        "first (backup_path). Works only for an account with write turned on."
    ),
)
@tool_errors
async def drive_replace(uid: str, local_path: str, expect_modified: str) -> dict:
    multi = await RUNTIME.get()
    # The tool always saves the previous content first; there is no way to skip it here.
    return await multi.replace(uid, local_path, expect_modified, backup=True)


@mcp.tool(
    name="drive_upload",
    description=(
        "WRITE. Add a local file to a Drive folder as a NEW file; it never overwrites. "
        "folder_uid is a folder uid or a shared drive uid; omit it for an account's My "
        "Drive root (pass `account`). A file of the same name already in the folder "
        "stops the upload with code 'name_exists'. convert=true turns an Office or text "
        "file into a Google Doc, Sheet or Slides file. Works only for an account with "
        "write turned on."
    ),
)
@tool_errors
async def drive_upload(
    local_path: str,
    folder_uid: str | None = None,
    account: str | None = None,
    name: str | None = None,
    convert: bool = False,
) -> dict:
    multi = await RUNTIME.get()
    return await multi.upload(
        local_path, folder_uid=folder_uid, account=account, name=name, convert=convert
    )


@mcp.tool(
    name="drive_doc_replace_text",
    description=(
        "WRITE. Replace exact text in a Google Doc. expect_count is how many places you "
        "expect to change: if the document holds the text a different number of times, "
        "nothing is changed (code 'count_mismatch'). `find` must sit inside one "
        "paragraph. Google keeps the earlier version in the document's version history. "
        "Not for Word files: use drive_download, edit, then drive_replace. Works only "
        "for an account with write turned on."
    ),
)
@tool_errors
async def drive_doc_replace_text(
    uid: str, find: str, replace: str, expect_count: int, match_case: bool = True
) -> dict:
    multi = await RUNTIME.get()
    return await multi.doc_replace_text(
        uid, find, replace, expect_count, match_case=match_case
    )


def main() -> None:
    """Entry point for `multidrive serve` and for MCP stdio launchers."""
    try:
        mcp.run(transport="stdio")
    finally:
        try:
            asyncio.run(RUNTIME.aclose())
        except RuntimeError:
            pass


HTTP_HOST = "127.0.0.1"


def http_security(port: int):
    """DNS-rebinding guard for the shared loopback server.

    Only loopback Host headers for this port pass, and any request carrying an Origin
    header is refused (allowed_origins is empty): MCP clients send none, browsers always
    do, so a web page can never drive the Drive accounts through this server.
    """
    from mcp.server.transport_security import TransportSecuritySettings

    return TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=[f"127.0.0.1:{port}", f"localhost:{port}"],
        allowed_origins=[],
    )


class _CappedLog:
    """Append-only text log that keeps one older file (`<name>.1`) past `limit` bytes."""

    encoding = "utf-8"

    def __init__(self, path: Path, limit: int = 5_000_000) -> None:
        self._path, self._limit = path, limit
        path.parent.mkdir(parents=True, exist_ok=True)
        self._open()

    def _open(self) -> None:
        self._file = open(self._path, "a", encoding="utf-8", buffering=1)
        self._size = self._path.stat().st_size
        if self._size > self._limit:
            self._rotate()

    def _rotate(self) -> None:
        self._file.close()
        try:
            self._path.replace(self._path.with_name(self._path.name + ".1"))
            self._size = 0
        except OSError:  # held open elsewhere: keep appending, try again a limit later
            self._size = -self._limit
        self._file = open(self._path, "a", encoding="utf-8", buffering=1)

    def write(self, text: str) -> int:
        if self._size > self._limit:
            self._rotate()
        self._size += len(text)
        return self._file.write(text)

    def flush(self) -> None:
        self._file.flush()

    def isatty(self) -> bool:
        return False


def _console_or_log() -> None:
    """Under pythonw (a logon task, no console) stdout/stderr are None; send them to a log.

    The log holds server lifecycle lines and request paths only: no tokens or file data.
    """
    import logging
    import sys

    # httpx logs every Google URL at INFO, search text included.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    if sys.stdout is not None and sys.stderr is not None:
        return
    stream = _CappedLog(config.home() / "serve-http.log")  # stays open for the process
    sys.stdout = sys.stdout or stream
    sys.stderr = sys.stderr or stream
    # The MCP library set up logging at import, when stderr was still None: its handler
    # would fail, with a traceback, on every line.
    for handler in logging.getLogger().handlers:
        if isinstance(handler, logging.StreamHandler) and handler.stream is None:
            handler.setStream(stream)


def _run_http(port: int) -> None:
    """`mcp.run` for HTTP, on a selector loop.

    Windows' default (proactor) loop closes the listening socket for good when a client
    drops its connection at the wrong moment (WinError 64), while the process lives on
    and serves nobody. The selector loop carries on accepting.
    """
    import anyio

    anyio.run(
        functools.partial(
            mcp.run_streamable_http_async,
            host=HTTP_HOST,
            port=port,
            transport_security=http_security(port),
        ),
        backend_options={"loop_factory": asyncio.SelectorEventLoop},
    )


def serve_http(port: int = 8767) -> None:
    """One long-running server every MCP client on this machine shares.

    Binds 127.0.0.1 only (never 0.0.0.0: that would expose Drive accounts to the LAN
    and tailnet).
    """
    if not 0 < port < 65536:
        raise ValueError(f"bad port {port}")
    _console_or_log()
    try:
        _run_http(port)

    finally:
        try:
            asyncio.run(RUNTIME.aclose())
        except RuntimeError:
            pass


if __name__ == "__main__":
    main()
