"""Fan-out across Google accounts.

Search is a k-way merge: each account's files arrive newest-first by
modifiedTime (`orderBy=modifiedTime desc`), and the merge always emits the
globally newest unemitted file. Drive refuses orderBy on fullText queries, so
those are fetched up to `Settings.fulltext_window` results per account and sorted
locally before merging. Partially consumed per-account state is parked in the
cursor store, which keeps ordering exact across pages.

One account failing (revoked grant, quota, outage) degrades that account only; the
rest still return, with the failure reported in `errors[]`.
"""

from __future__ import annotations

import asyncio
import hashlib
import mimetypes
import os
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from . import config
from .config import SETTINGS
from .credentials import CredentialManager
from .cursors import CursorStore
from .drive import DriveClient, ensure_writable
from .errors import (
    Conflict,
    MultiDriveError,
    NotFound,
    PermissionDenied,
    ReadRefused,
    TooLarge,
    WriteRefused,
)
from .http import HttpClient
from .query import build_q, escape, uses_fulltext
from .render import (
    DOWNLOAD_EXPORTS,
    GOOGLE_DOC,
    GOOGLE_FOLDER,
    GOOGLE_PREFIX,
    GOOGLE_SHEET,
    GOOGLE_SHORTCUT,
    GOOGLE_SLIDES,
    PDF,
    READ_EXPORTS,
    XLSX,
    decode_text,
    is_text,
    pdf_to_text,
    safe_filename,
    xlsx_to_text,
)
from .store import Account, AccountStore

UID_SEP = ":"
MY_DRIVE = "my drive"

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
# Content types for the files people actually upload; anything else falls back to
# the standard library's guess, then to application/octet-stream.
_MIME_BY_EXT = {
    ".docx": DOCX,
    ".xlsx": XLSX,
    ".pptx": PPTX,
    ".pdf": PDF,
    ".doc": "application/msword",
    ".xls": "application/vnd.ms-excel",
    ".ppt": "application/vnd.ms-powerpoint",
    ".odt": "application/vnd.oasis.opendocument.text",
    ".ods": "application/vnd.oasis.opendocument.spreadsheet",
    ".odp": "application/vnd.oasis.opendocument.presentation",
    ".rtf": "application/rtf",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values",
    ".json": "application/json",
    ".html": "text/html",
    ".htm": "text/html",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".zip": "application/zip",
}
# drive_upload(convert=True): which Google-native type Drive turns each file into.
_CONVERT_TARGETS = {
    **dict.fromkeys((".docx", ".doc", ".odt", ".rtf", ".txt", ".html", ".htm"), GOOGLE_DOC),
    **dict.fromkeys((".xlsx", ".xls", ".ods", ".csv", ".tsv"), GOOGLE_SHEET),
    **dict.fromkeys((".pptx", ".ppt", ".odp"), GOOGLE_SLIDES),
}
_REPLACE_FIELDS = (
    "id,name,mimeType,modifiedTime,md5Checksum,size,driveId,parents,webViewLink,trashed,"
    "shortcutDetails,lastModifyingUser(displayName,emailAddress),capabilities(canEdit)"
)


def guess_mime(name: str) -> str:
    ext = Path(name).suffix.lower()
    return _MIME_BY_EXT.get(ext) or mimetypes.guess_type(name)[0] or "application/octet-stream"


def _md5(data: bytes) -> str:
    """Drive reports an MD5 for stored files; this is a transfer check, not security."""
    return hashlib.md5(data, usedforsecurity=False).hexdigest()


def _within(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
    except ValueError:
        return False
    return True


def _local_file(local_path: str) -> tuple[Path, bytes]:
    """Read the local file a write tool was asked to send, within the size cap.

    The connector's own state (token stores and keys, here and in multigmail's
    folder) is never sent; only its downloads and backups subfolders are allowed.
    """
    if not local_path or not str(local_path).strip():
        raise ValueError("local_path is required")
    path = Path(str(local_path).strip()).expanduser()
    if not path.is_file():
        raise WriteRefused("local_file_missing", f"no such local file: {path}")
    protected = any(_within(path, root) for root in (config.home(), config.multigmail_home()))
    allowed = any(_within(path, root) for root in (config.downloads_dir(), config.backups_dir()))
    if protected and not allowed:
        raise WriteRefused(
            "protected_path",
            "refusing to send a file from the connector's own state folder",
        )
    size = path.stat().st_size
    if size == 0:
        raise WriteRefused("empty_file", f"{path.name!r} is empty; refusing to send it")
    if size > SETTINGS.max_upload_bytes:
        raise TooLarge(
            f"{path.name!r} is {size} bytes, above MULTIDRIVE_MAX_UPLOAD_BYTES "
            f"({SETTINGS.max_upload_bytes})"
        )
    return path, path.read_bytes()


def _check_target(meta: dict, name: str) -> None:
    """Refuse a write to something that is not a plain, live, editable file."""
    mime = meta.get("mimeType") or ""
    if mime == GOOGLE_SHORTCUT:
        raise WriteRefused("shortcut", f"{name!r} is a shortcut; pass the uid of its target")
    if mime == GOOGLE_FOLDER:
        raise WriteRefused("folder", f"{name!r} is a folder")
    if meta.get("trashed"):
        raise WriteRefused("trashed", f"{name!r} is in the trash")
    if (meta.get("capabilities") or {}).get("canEdit") is False:
        raise WriteRefused("no_edit_access", f"this account can view {name!r} but not edit it")


def make_uid(alias: str, file_id: str) -> str:
    return f"{alias}{UID_SEP}{file_id}"


def split_uid(uid: str) -> tuple[str, str]:
    alias, sep, file_id = (uid or "").partition(UID_SEP)
    if not sep or not alias or not file_id:
        raise ValueError(f"malformed uid {uid!r}; expected '<account>{UID_SEP}<file_id>'")
    return alias, file_id


def summarize(item: dict, alias: str) -> dict:
    """Compact, model-facing record for one file."""
    owners = [o.get("emailAddress") or o.get("displayName") for o in item.get("owners") or []]
    record = {
        "uid": make_uid(alias, item.get("id", "")),
        "acct": alias,
        "id": item.get("id"),
        "name": item.get("name"),
        "mime": item.get("mimeType"),
        "modified": item.get("modifiedTime"),
        "owners": [o for o in owners if o],
        "drive": item.get("driveId") or MY_DRIVE,
        "parents": item.get("parents") or [],
        "size": int(item["size"]) if str(item.get("size", "")).isdigit() else None,
        "link": item.get("webViewLink"),
    }
    return {k: v for k, v in record.items() if v not in (None, [], "")}


@dataclass
class _Stream:
    """Partially consumed result stream for one account."""

    alias: str
    buf: deque = field(default_factory=deque)
    page_token: str | None = None
    started: bool = False
    exhausted: bool = False
    capped: bool = False
    incomplete: bool = False

    @property
    def done(self) -> bool:
        if self.buf:
            return False
        return self.exhausted or (self.started and not self.page_token)


@dataclass
class _SearchState:
    q: str
    ordered: bool
    shared_drives: bool
    streams: dict[str, _Stream]


@dataclass
class _ListState:
    alias: str
    q: str
    drive_id: str | None
    folder: dict
    page_token: str | None


class MultiDrive:
    def __init__(
        self,
        store: AccountStore,
        creds: CredentialManager,
        http: HttpClient,
        cursors: CursorStore | None = None,
    ):
        self.store = store
        self.creds = creds
        self.http = http
        self.cursors = cursors or CursorStore()
        self._clients: dict[str, DriveClient] = {}
        self._global_sem = asyncio.Semaphore(SETTINGS.global_concurrency)
        self._account_sems: dict[str, asyncio.Semaphore] = {}

    # -- plumbing ------------------------------------------------------------
    def client(self, alias: str) -> DriveClient:
        if alias not in self._clients:
            self._clients[alias] = DriveClient(alias, self.creds, self.http)
        return self._clients[alias]

    def _sem(self, alias: str) -> asyncio.Semaphore:
        if alias not in self._account_sems:
            self._account_sems[alias] = asyncio.Semaphore(SETTINGS.per_account_concurrency)
        return self._account_sems[alias]

    async def _guarded(self, alias: str, coro_factory):
        async with self._global_sem, self._sem(alias):
            return await coro_factory()

    @staticmethod
    def _err(alias: str, exc: Exception) -> dict:
        if isinstance(exc, MultiDriveError):
            return {"acct": alias, **exc.as_dict()}
        return {"acct": alias, "code": exc.__class__.__name__, "message": str(exc)}

    def _resolve_uid(self, uid: str) -> tuple[str, str]:
        alias, file_id = split_uid(uid)
        self.store.get(alias)  # validates the alias, raises AccountNotFound
        return alias, file_id

    # -- search --------------------------------------------------------------
    async def search(
        self,
        query: str | None = None,
        accounts: list[str] | None = None,
        shared_drives: bool = True,
        mime: str | None = None,
        modified_after: str | None = None,
        limit: int = 25,
        cursor: str | None = None,
    ) -> dict:
        limit = max(1, min(int(limit), 200))
        if cursor:
            state: _SearchState = self.cursors.take(cursor)
        else:
            q = build_q(query, mime, modified_after)
            selected: list[Account] = self.store.resolve(accounts)
            state = _SearchState(
                q=q,
                ordered=not uses_fulltext(q),
                shared_drives=shared_drives,
                streams={a.alias: _Stream(alias=a.alias) for a in selected},
            )

        errors: list[dict] = []
        results: list[dict] = []
        while len(results) < limit:
            hungry = [s for s in state.streams.values() if not s.buf and not s.done]
            if hungry:
                filled = await asyncio.gather(
                    *(self._refill(state, s) for s in hungry), return_exceptions=True
                )
                for stream, outcome in zip(hungry, filled, strict=True):
                    if isinstance(outcome, Exception):
                        stream.exhausted = True
                        stream.buf.clear()
                        errors.append(self._err(stream.alias, outcome))
            candidates = [s for s in state.streams.values() if s.buf]
            if not candidates:
                break
            newest = max(candidates, key=lambda s: s.buf[0].get("modifiedTime") or "")
            results.append(summarize(newest.buf.popleft(), newest.alias))

        payload: dict = {
            "count": len(results),
            "accounts": sorted(state.streams),
            "q": state.q,
            "results": results,
        }
        if any(not s.done for s in state.streams.values()):
            payload["cursor"] = self.cursors.put(state)
        capped = sorted(a for a, s in state.streams.items() if s.capped)
        if capped:
            payload["capped"] = capped
            payload["note"] = (
                f"full-text results are relevance-ranked by Drive; the newest-first merge "
                f"covers the top {SETTINGS.fulltext_window} per account. Narrow the query "
                "or add modified_after for older matches."
            )
        incomplete = sorted(a for a, s in state.streams.items() if s.incomplete)
        if incomplete:
            payload["incomplete"] = incomplete
        if errors:
            payload["errors"] = errors
        return payload

    async def _list_page(self, state: _SearchState, stream: _Stream) -> None:
        client = self.client(stream.alias)
        data = await self._guarded(
            stream.alias,
            lambda: client.list_files(
                state.q,
                page_token=stream.page_token,
                all_drives=state.shared_drives,
                order_by="modifiedTime desc" if state.ordered else None,
            ),
        )
        stream.started = True
        stream.buf.extend(data.get("files") or [])
        stream.page_token = data.get("nextPageToken")
        stream.incomplete = stream.incomplete or bool(data.get("incompleteSearch"))

    async def _refill(self, state: _SearchState, stream: _Stream) -> None:
        if state.ordered:
            while not stream.buf and not stream.done:
                await self._list_page(state, stream)
            return
        # fullText: gather a bounded window, then sort it newest-first locally.
        while (not stream.started or stream.page_token) and (
            len(stream.buf) < SETTINGS.fulltext_window
        ):
            await self._list_page(state, stream)
        if stream.page_token:
            stream.capped = True
        stream.page_token = None
        stream.exhausted = True
        stream.buf = deque(
            sorted(stream.buf, key=lambda f: f.get("modifiedTime") or "", reverse=True)
        )

    # -- single file ---------------------------------------------------------
    async def get(self, uid: str) -> dict:
        alias, file_id = self._resolve_uid(uid)
        client = self.client(alias)
        meta = await client.get_file(file_id)
        record = summarize(meta, alias)
        for key in ("description", "createdTime", "viewedByMeTime", "starred", "shared",
                    "ownedByMe", "fileExtension", "md5Checksum"):
            if meta.get(key) not in (None, ""):
                record[key] = meta[key]
        for key in ("lastModifyingUser", "sharingUser"):
            person = meta.get(key) or {}
            if person:
                record[key] = person.get("emailAddress") or person.get("displayName")
        shortcut = meta.get("shortcutDetails") or {}
        if shortcut.get("targetId"):
            record["target_uid"] = make_uid(alias, shortcut["targetId"])
            record["target_mime"] = shortcut.get("targetMimeType")
        record["path"] = await self._path(client, meta)
        return record

    async def _path(self, client: DriveClient, meta: dict) -> str:
        """Best effort folder path, walking parents up to `Settings.path_depth` levels.

        Shared drive roots show as `[Drive name]` (drives.get). A parent the account
        cannot see, a loop, or the depth cap shows as `...`.
        """
        names: list[str] = []
        prefix = ""
        parents = meta.get("parents") or []
        seen: set[str] = set()
        depth = 0
        while parents:
            parent_id = parents[0]
            if depth >= SETTINGS.path_depth or parent_id in seen:
                prefix = "..."
                break
            depth += 1
            seen.add(parent_id)
            if meta.get("driveId") and parent_id == meta["driveId"]:
                try:
                    drive = await client.get_drive(parent_id)
                    prefix = f"[{drive.get('name') or parent_id}]"
                except (NotFound, PermissionDenied):
                    prefix = "[shared drive]"
                break
            try:
                parent = await client.get_file(parent_id, fields="id,name,parents,driveId")
            except (NotFound, PermissionDenied):
                prefix = "..."
                break
            names.append(parent.get("name") or parent_id)
            parents = parent.get("parents") or []
        segments = [prefix, *reversed(names), meta.get("name") or ""]
        return "/".join(s for s in segments if s)

    async def _resolve_shortcut(self, alias: str, file_id: str, meta: dict) -> tuple[str, dict]:
        if meta.get("mimeType") != GOOGLE_SHORTCUT:
            return file_id, meta
        target = (meta.get("shortcutDetails") or {}).get("targetId")
        if not target:
            raise ReadRefused("unsupported", "shortcut has no target")
        return target, await self.client(alias).get_file(
            target, fields="id,name,mimeType,size,modifiedTime,webViewLink"
        )

    async def _collect(self, stream_cm, cap: int) -> bytes:
        buf = bytearray()
        async with stream_cm as resp:
            async for chunk in resp.aiter_bytes():
                buf.extend(chunk)
                if len(buf) > cap:
                    raise TooLarge(
                        f"file exceeds {cap} bytes (MULTIDRIVE_MAX_READ_BYTES); use drive_download"
                    )
        return bytes(buf)

    async def read(self, uid: str, max_chars: int = 20_000) -> dict:
        max_chars = max(1, min(int(max_chars), 2_000_000))
        alias, file_id = self._resolve_uid(uid)
        client = self.client(alias)
        meta = await client.get_file(file_id, fields="id,name,mimeType,size,modifiedTime,"
                                     "webViewLink,shortcutDetails")
        file_id, meta = await self._resolve_shortcut(alias, file_id, meta)
        mime = meta.get("mimeType") or ""
        name = meta.get("name") or ""
        size = int(meta["size"]) if str(meta.get("size", "")).isdigit() else None
        cap = SETTINGS.max_read_bytes
        extra: dict = {}

        if mime == GOOGLE_FOLDER:
            raise ReadRefused("folder", f"{name!r} is a folder; use drive_list")
        if mime in READ_EXPORTS:
            target = READ_EXPORTS[mime]
            data = await self._collect(client.export(file_id, target), cap)
            if mime == GOOGLE_SHEET:
                text, extra = xlsx_to_text(data, max_chars)
                via = "export:xlsx"
            else:
                text, via = decode_text(data), "export:text/plain"
        elif mime.startswith(GOOGLE_PREFIX):
            raise ReadRefused(
                "binary", f"use drive_download: {name!r} is {mime}, which has no text export"
            )
        elif size is not None and size > cap:
            raise TooLarge(
                f"{name!r} is {size} bytes, above the read cap {cap}; use drive_download"
            )
        elif mime == PDF:
            data = await self._collect(client.media(file_id), cap)
            text, extra = pdf_to_text(data, max_chars)
            via = "pdf"
        elif mime == XLSX:
            data = await self._collect(client.media(file_id), cap)
            text, extra = xlsx_to_text(data, max_chars)
            via = "xlsx"
        elif is_text(mime, name):
            data = await self._collect(client.media(file_id), cap)
            try:
                text = decode_text(data)
            except ValueError:
                raise ReadRefused(
                    "binary", f"use drive_download: {name!r} is not decodable text"
                ) from None
            via = "text"
        else:
            raise ReadRefused(
                "binary", f"use drive_download: {name!r} is {mime or 'unknown type'}, not text"
            )

        truncated = len(text) > max_chars
        return {
            "uid": make_uid(alias, file_id),
            "acct": alias,
            "name": name,
            "mime": mime,
            "modified": meta.get("modifiedTime"),
            "via": via,
            "chars": min(len(text), max_chars),
            "total_chars": len(text),
            "truncated": truncated,
            **extra,
            "text": text[:max_chars],
        }

    async def download(self, uid: str, dest_dir: str | None = None) -> dict:
        alias, file_id = self._resolve_uid(uid)
        client = self.client(alias)
        meta = await client.get_file(file_id, fields="id,name,mimeType,size,shortcutDetails")
        file_id, meta = await self._resolve_shortcut(alias, file_id, meta)
        mime = meta.get("mimeType") or ""
        name = meta.get("name") or file_id
        if mime == GOOGLE_FOLDER:
            raise ReadRefused("folder", f"{name!r} is a folder; use drive_list")
        if mime in DOWNLOAD_EXPORTS:
            export_mime, extension = DOWNLOAD_EXPORTS[mime]
            stream_cm = client.export(file_id, export_mime)
            saved_mime = export_mime
        elif mime.startswith(GOOGLE_PREFIX):
            raise ReadRefused("unsupported", f"{name!r} is {mime}, which cannot be exported")
        else:
            size = int(meta["size"]) if str(meta.get("size", "")).isdigit() else None
            if size is not None and size > SETTINGS.max_download_bytes:
                raise TooLarge(f"{name!r} is {size} bytes, above MULTIDRIVE_MAX_DOWNLOAD_BYTES")
            extension, stream_cm, saved_mime = "", client.media(file_id), mime

        folder = Path(dest_dir).expanduser() if dest_dir else config.downloads_dir()
        folder.mkdir(parents=True, exist_ok=True)
        target = _unique(folder / safe_filename(name, extension))
        tmp = target.with_name(f".{target.name}.{uuid.uuid4().hex}.part")
        written = 0
        try:
            async with stream_cm as resp:
                with open(tmp, "wb") as out:
                    async for chunk in resp.aiter_bytes():
                        written += len(chunk)
                        if written > SETTINGS.max_download_bytes:
                            raise TooLarge("download exceeded MULTIDRIVE_MAX_DOWNLOAD_BYTES")
                        out.write(chunk)
            os.replace(tmp, target)
        finally:
            tmp.unlink(missing_ok=True)
        result = {
            "uid": make_uid(alias, file_id),
            "acct": alias,
            "name": name,
            "path": str(target),
            "bytes": written,
            "mime": saved_mime,
        }
        if saved_mime != mime:
            result["exported_from"] = mime
        return result

    # -- writes (write tier only) --------------------------------------------
    async def replace(
        self, uid: str, local_path: str, expect_modified: str, backup: bool = True
    ) -> dict:
        """Give an existing stored file (Word, PDF, ...) the bytes of a local file.

        Nothing is sent unless the Drive copy is still the one the caller read
        (`expect_modified`), the local file is the same kind of file, and the previous
        content has been saved locally. Name, folder and sharing never change.
        """
        alias, file_id = self._resolve_uid(uid)
        ensure_writable(self.store.get(alias))
        expected = (expect_modified or "").strip()
        if not expected:
            raise ValueError(
                "expect_modified is required: pass the `modified` value drive_get "
                "returned when you read the file"
            )
        path, data = _local_file(local_path)
        client = self.client(alias)
        meta = await client.get_file(file_id, fields=_REPLACE_FIELDS)
        name = meta.get("name") or file_id
        mime = meta.get("mimeType") or ""
        _check_target(meta, name)
        if mime.startswith(GOOGLE_PREFIX):
            hint = (
                "change its text with drive_doc_replace_text"
                if mime == GOOGLE_DOC
                else "it cannot be replaced by an upload"
            )
            raise WriteRefused("google_native", f"{name!r} is a Google-native file; {hint}")
        if meta.get("modifiedTime") != expected:
            person = meta.get("lastModifyingUser") or {}
            who = person.get("emailAddress") or person.get("displayName")
            raise Conflict(
                f"{name!r} changed since you read it: Drive shows it modified "
                f"{meta.get('modifiedTime')}{f' by {who}' if who else ''}, and you expected "
                f"{expected}. Nothing was written. Read it again and redo the edit on the "
                "current copy."
            )
        remote_ext = Path(name).suffix.lower()
        same_kind = (
            path.suffix.lower() == remote_ext if remote_ext else guess_mime(path.name) == mime
        )
        if not same_kind:
            raise WriteRefused(
                "type_mismatch",
                f"{path.name!r} is not the same kind of file as {name!r} ({mime}); "
                "nothing was written",
            )
        local_md5 = _md5(data)
        if meta.get("md5Checksum") == local_md5:
            raise WriteRefused(
                "unchanged", f"{path.name!r} is identical to the Drive copy of {name!r}"
            )
        backup_path = await self._backup(client, file_id, name, meta) if backup else None
        new = await self._guarded(alias, lambda: client.replace_content(file_id, mime, data))
        result = summarize({**meta, **new}, alias)
        result.update(
            bytes=len(data),
            md5Checksum=new.get("md5Checksum"),
            verified=new.get("md5Checksum") == local_md5,
            previous_modified=meta.get("modifiedTime"),
            previous_md5=meta.get("md5Checksum"),
        )
        if backup_path:
            result["backup_path"] = str(backup_path)
        if not result["verified"]:
            result["note"] = (
                "Drive did not report a checksum matching the local file; download the "
                "file and compare before relying on it"
            )
        return {k: v for k, v in result.items() if v is not None}

    async def _backup(self, client: DriveClient, file_id: str, name: str, meta: dict) -> Path:
        """Save the file's current bytes under MULTIDRIVE_HOME/backups before a replace."""
        cap = SETTINGS.max_download_bytes
        buf = bytearray()
        async with client.media(file_id) as resp:
            async for chunk in resp.aiter_bytes():
                buf.extend(chunk)
                if len(buf) > cap:
                    raise TooLarge(f"{name!r} is too large to back up; nothing was written")
        want = meta.get("md5Checksum")
        if want and _md5(bytes(buf)) != want:
            raise WriteRefused(
                "backup_failed",
                f"the backup of {name!r} did not match Drive's checksum; nothing was written",
            )
        folder = config.backups_dir() / safe_filename(file_id)
        folder.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        target = _unique(folder / safe_filename(f"{stamp} {name}"))
        target.write_bytes(bytes(buf))
        return target

    async def upload(
        self,
        local_path: str,
        folder_uid: str | None = None,
        account: str | None = None,
        name: str | None = None,
        convert: bool = False,
    ) -> dict:
        """Add a local file to a Drive folder as a new file. Never overwrites.

        A file of the same name already in the folder stops the upload, so a repeat
        call cannot leave duplicates. `convert=True` asks Drive to turn an Office or
        text file into the matching Google Doc, Sheet or Slides file.
        """
        if folder_uid:
            alias, folder_id = self._resolve_uid(folder_uid)
        else:
            alias, folder_id = self._single_account(account).alias, "root"
        ensure_writable(self.store.get(alias))
        path, data = _local_file(local_path)
        source_mime = guess_mime(path.name)
        target_mime = None
        if convert:
            target_mime = _CONVERT_TARGETS.get(path.suffix.lower())
            if not target_mime:
                raise WriteRefused(
                    "cannot_convert",
                    f"{path.name!r} cannot be converted to a Google Doc, Sheet or Slides file",
                )
        final = (name or (path.stem if convert else path.name)).strip()
        if not final or len(final) > 255 or any(ord(ch) < 32 for ch in final):
            raise ValueError("name must be 1 to 255 printable characters")
        client = self.client(alias)
        folder = await client.get_file(
            folder_id, fields="id,name,mimeType,driveId,trashed,capabilities(canAddChildren)"
        )
        folder_name = folder.get("name") or folder_id
        if folder.get("mimeType") != GOOGLE_FOLDER:
            raise WriteRefused("not_a_folder", f"{folder_name!r} is not a folder")
        if folder.get("trashed"):
            raise WriteRefused("trashed", f"the folder {folder_name!r} is in the trash")
        if (folder.get("capabilities") or {}).get("canAddChildren") is False:
            raise WriteRefused(
                "no_edit_access", f"this account cannot add files to {folder_name!r}"
            )
        real_id = folder.get("id") or folder_id
        existing = await client.list_files(
            f"name = '{escape(final)}' and '{escape(real_id)}' in parents and trashed = false",
            page_size=5,
            all_drives=True,
            drive_id=folder.get("driveId"),
        )
        clash = existing.get("files") or []
        if clash:
            raise WriteRefused(
                "name_exists",
                f"{final!r} already exists in {folder_name!r} as "
                f"{make_uid(alias, clash[0].get('id', ''))}; change that file with "
                "drive_replace, or pass a different name",
            )
        created = await self._guarded(
            alias, lambda: client.create_file(final, real_id, source_mime, data, target_mime)
        )
        result = summarize(created, alias)
        result["bytes"] = len(data)
        if target_mime:
            result["converted_from"] = source_mime
        else:
            result["md5Checksum"] = created.get("md5Checksum")
            result["verified"] = created.get("md5Checksum") == _md5(data)
            if not result["verified"]:
                result["note"] = (
                    "Drive did not report a checksum matching the local file; download "
                    "the file and compare before relying on it"
                )
        return {k: v for k, v in result.items() if v is not None}

    async def doc_replace_text(
        self,
        uid: str,
        find: str,
        replace: str,
        expect_count: int,
        match_case: bool = True,
    ) -> dict:
        """Replace exact text in a Google Doc, only where the caller expects it.

        The document's text is counted first; if `find` does not appear exactly
        `expect_count` times nothing is sent. The edit applies only if the document
        has not changed since it was counted. Google keeps the earlier version in the
        document's version history.
        """
        alias, file_id = self._resolve_uid(uid)
        ensure_writable(self.store.get(alias))
        if not find:
            raise ValueError("find must not be empty")
        if "\n" in find or "\r" in find:
            raise ValueError("find cannot span paragraphs; replace one paragraph's text at a time")
        if find == replace:
            raise ValueError("find and replace are the same text")
        expect = int(expect_count)
        if expect < 1:
            raise ValueError("expect_count must be 1 or more: how many places should change")
        client = self.client(alias)
        meta = await client.get_file(
            file_id,
            fields="id,name,mimeType,modifiedTime,webViewLink,trashed,capabilities(canEdit)",
        )
        name = meta.get("name") or file_id
        mime = meta.get("mimeType") or ""
        _check_target(meta, name)
        if mime != GOOGLE_DOC:
            raise WriteRefused(
                "not_a_google_doc",
                f"{name!r} is {mime or 'an unknown type'}, not a Google Doc. For a Word or "
                "other stored file: drive_download it, edit the copy, then drive_replace",
            )
        text = decode_text(
            await self._collect(client.export(file_id, "text/plain"), SETTINGS.max_read_bytes)
        )
        found = text.count(find) if match_case else text.casefold().count(find.casefold())
        if found != expect:
            raise WriteRefused(
                "count_mismatch",
                f"{name!r} contains that text {found} time(s), not {expect}; nothing was changed",
            )
        revision = (await client.doc_revision(file_id)).get("revisionId")
        if not revision:
            raise WriteRefused(
                "no_revision", f"Google did not report a revision for {name!r}; nothing was changed"
            )
        reply = await self._guarded(
            alias,
            lambda: client.doc_replace_text(file_id, find, replace, match_case, revision),
        )
        changed = sum(
            int((item.get("replaceAllText") or {}).get("occurrencesChanged") or 0)
            for item in reply.get("replies") or []
        )
        result = {
            "uid": make_uid(alias, file_id),
            "acct": alias,
            "name": name,
            "link": meta.get("webViewLink"),
            "occurrences_changed": changed,
            "expected": expect,
            "verified": changed == expect,
        }
        if changed != expect:
            result["note"] = (
                "Google changed a different number of places than expected; check the "
                "document and its version history"
            )
        return {k: v for k, v in result.items() if v is not None}

    # -- folders -------------------------------------------------------------
    def _single_account(self, account: str | None) -> Account:
        if account:
            return self.store.resolve([account])[0]
        enabled = self.store.resolve(None)
        if len(enabled) == 1:
            return enabled[0]
        names = ", ".join(a.alias for a in enabled) or "<none connected>"
        raise ValueError(f"pass `account` (one of: {names}) or a folder_uid")

    async def list(
        self,
        folder_uid: str | None = None,
        account: str | None = None,
        limit: int = 100,
        cursor: str | None = None,
    ) -> dict:
        limit = max(1, min(int(limit), 1000))
        if cursor:
            state: _ListState = self.cursors.take(cursor)
        else:
            if folder_uid:
                alias, folder_id = self._resolve_uid(folder_uid)
            else:
                alias, folder_id = self._single_account(account).alias, "root"
            client = self.client(alias)
            folder = await client.get_file(folder_id, fields="id,name,mimeType,driveId")
            if folder.get("mimeType") != GOOGLE_FOLDER:
                raise ReadRefused("not_a_folder", f"{folder.get('name')!r} is not a folder")
            real_id = folder.get("id") or folder_id
            drive_id = folder.get("driveId")
            name = folder.get("name")
            if drive_id and drive_id == real_id:
                try:
                    name = (await client.get_drive(drive_id)).get("name", name)
                except MultiDriveError:
                    pass
            state = _ListState(
                alias=alias,
                q=f"'{escape(real_id)}' in parents and trashed = false",
                drive_id=drive_id,
                folder={"uid": make_uid(alias, real_id), "name": name,
                        "drive": drive_id or MY_DRIVE},
                page_token=None,
            )
        data = await self.client(state.alias).list_files(
            state.q,
            page_token=state.page_token,
            page_size=limit,
            all_drives=True,
            order_by="folder,name",
            drive_id=state.drive_id,
        )
        results = [summarize(item, state.alias) for item in data.get("files") or []]
        payload: dict = {
            "acct": state.alias,
            "folder": state.folder,
            "count": len(results),
            "results": results,
        }
        if data.get("nextPageToken"):
            state.page_token = data["nextPageToken"]
            payload["cursor"] = self.cursors.put(state)
        return payload

    async def shared_drives(self, accounts: list[str] | None = None) -> dict:
        selected = self.store.resolve(accounts)
        out: dict = {"accounts": {}, "errors": []}

        async def one(acc: Account) -> list[dict]:
            client = self.client(acc.alias)
            drives: list[dict] = []
            token = None
            while True:
                data = await self._guarded(
                    acc.alias, lambda page=token: client.list_drives(page)
                )
                drives.extend(data.get("drives") or [])
                token = data.get("nextPageToken")
                if not token:
                    return drives

        gathered = await asyncio.gather(*(one(acc) for acc in selected), return_exceptions=True)
        for acc, outcome in zip(selected, gathered, strict=True):
            if isinstance(outcome, Exception):
                out["errors"].append(self._err(acc.alias, outcome))
                continue
            out["accounts"][acc.alias] = [
                {"uid": make_uid(acc.alias, d["id"]), "name": d.get("name")} for d in outcome
            ]
        if not out["errors"]:
            del out["errors"]
        return out

    async def status(self, accounts: list[str] | None = None, probe: bool = True) -> dict:
        selected = self.store.resolve(accounts) if accounts else self.store.list()

        async def one(acc: Account) -> dict:
            row = acc.public()
            if not probe or acc.disabled:
                return row
            try:
                about = await self.client(acc.alias).about()
                user = about.get("user") or {}
                row["ok"] = True
                row["drive_user"] = user.get("emailAddress")
                quota = about.get("storageQuota") or {}
                if quota.get("usage"):
                    row["usage_bytes"] = int(quota["usage"])
            except Exception as exc:
                row["ok"] = False
                row.update(self._err(acc.alias, exc))
            return row

        rows = list(await asyncio.gather(*(one(acc) for acc in selected)))
        return {
            "count": len(rows),
            "healthy": sum(1 for r in rows if r.get("ok", not probe)),
            "accounts": rows,
        }


def _unique(path: Path) -> Path:
    if not path.exists():
        return path
    stem, suffix = path.stem, path.suffix
    for n in range(1, 10_000):
        candidate = path.with_name(f"{stem} ({n}){suffix}")
        if not candidate.exists():
            return candidate
    raise TooLarge(f"too many files named {path.name} in {path.parent}")
