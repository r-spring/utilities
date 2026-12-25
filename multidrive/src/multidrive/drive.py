"""Per-account Drive API surface: GET for every read, three allow-listed writes.

Reads: `_guard` refuses any method other than GET and any URL outside
https://www.googleapis.com/drive/v3/ before a token is even minted. Every read goes
through `_get`/`_stream`, which attach a fresh access token and, on a 401, refresh
once and replay.

Writes exist only for an account on the write tier and go through `_write`, which
checks, in this order and before any token is minted or byte is sent:

1. the request is one of `http.WRITE_RULES` (create a file, replace a file's content,
   replace text in a Google Doc);
2. `ensure_writable`: writing is not switched off for the process and the account is
   an OAuth account whose holder granted the write tier.

There is no method here, and no rule in the HTTP layer, that deletes, trashes, shares,
copies, moves or renames anything. tests/test_read_only.py and tests/test_write.py pin
this.
"""

from __future__ import annotations

import contextlib
import json
import re
import uuid
from collections.abc import AsyncIterator
from urllib.parse import urlsplit

import httpx

from .config import DOCS_API, DOCS_HOST, DRIVE_API, DRIVE_HOST, SETTINGS, UPLOAD_API
from .credentials import CredentialManager
from .errors import ApiError, ForbiddenOperation, WriteDisabled, WriteNotEnabled
from .http import CREATE_METADATA_KEYS, HttpClient, require_write_rule
from .scopes import can_write
from .store import OAUTH, Account

FILE_LIST_FIELDS = (
    "id,name,mimeType,modifiedTime,owners(displayName,emailAddress),driveId,parents,"
    "size,webViewLink"
)
FILE_FULL_FIELDS = (
    "id,name,mimeType,description,createdTime,modifiedTime,viewedByMeTime,"
    "owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress),"
    "sharingUser(displayName,emailAddress),driveId,parents,size,webViewLink,starred,"
    "shared,ownedByMe,fileExtension,md5Checksum,shortcutDetails,trashed"
)
# What a write returns about the file it made or changed.
WRITE_FIELDS = (
    "id,name,mimeType,modifiedTime,driveId,parents,size,webViewLink,md5Checksum,headRevisionId"
)
_DOC_PATH = re.compile(r"/v1/documents/[A-Za-z0-9_-]+")


def _guard(method: str, url: str) -> None:
    """Allow only GET requests to Drive v3 read endpoints."""
    if method.upper() != "GET":
        raise ForbiddenOperation(f"multidrive reads are GET only: HTTP {method.upper()} is refused")
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.hostname != DRIVE_HOST or not parts.path.startswith(
        "/drive/v3/"
    ):
        raise ForbiddenOperation(f"refused request outside the Drive v3 API: {url}")


def _docs_guard(url: str) -> None:
    """Allow only a GET of one Google Doc (used to learn its revision before an edit)."""
    parts = urlsplit(url)
    if (
        parts.scheme != "https"
        or parts.hostname != DOCS_HOST
        or parts.query
        or not _DOC_PATH.fullmatch(parts.path)
    ):
        raise ForbiddenOperation(f"refused request outside the Docs v1 document read: {url}")


def ensure_writable(account: Account) -> None:
    """Refuse unless this process and this account both allow writing. Does no I/O."""
    if not SETTINGS.write_enabled:
        raise WriteDisabled("writing is switched off for this process (MULTIDRIVE_WRITE=off)")
    if account.disabled:
        raise WriteNotEnabled(account.alias, "the account is disabled")
    if account.auth_type != OAUTH:
        raise WriteNotEnabled(
            account.alias,
            "it is connected through a service account, and those stay read only",
        )
    if not can_write(account.scopes):
        raise WriteNotEnabled(account.alias)


def _multipart(metadata: dict, mime: str, data: bytes) -> tuple[bytes, str]:
    """A multipart/related body: the JSON metadata, then the file's bytes."""
    extra = set(metadata) - CREATE_METADATA_KEYS
    if extra:
        raise ForbiddenOperation(f"refused file metadata keys: {', '.join(sorted(extra))}")
    boundary = f"multidrive-{uuid.uuid4().hex}"
    head = (
        f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
        f"{json.dumps(metadata)}\r\n--{boundary}\r\nContent-Type: {mime}\r\n\r\n"
    ).encode()
    body = head + data + f"\r\n--{boundary}--\r\n".encode()
    return body, f"multipart/related; boundary={boundary}"


class DriveClient:
    def __init__(self, alias: str, creds: CredentialManager, http: HttpClient):
        self.alias = alias
        self.creds = creds
        self.http = http

    async def _get(self, path: str, params: dict | None = None, method: str = "GET") -> dict:
        url = f"{DRIVE_API}{path}"
        _guard(method, url)
        return await self._get_url(url, params)

    async def _get_url(self, url: str, params: dict | None) -> dict:
        """GET with a fresh token and one 401 replay. Callers guard `url` first."""
        token = await self.creds.access_token(self.alias)
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        try:
            return await self.http.get_json(url, params=params, headers=headers)
        except ApiError as exc:
            if exc.status != 401:
                raise
        token = await self.creds.access_token(self.alias, force=True)
        headers["Authorization"] = f"Bearer {token}"
        return await self.http.get_json(url, params=params, headers=headers)

    async def _open(self, url: str, params: dict | None) -> httpx.Response:
        token = await self.creds.access_token(self.alias)
        try:
            return await self.http.open(
                "GET", url, params=params, headers={"Authorization": f"Bearer {token}"}
            )
        except ApiError as exc:
            if exc.status != 401:
                raise
        token = await self.creds.access_token(self.alias, force=True)
        return await self.http.open(
            "GET", url, params=params, headers={"Authorization": f"Bearer {token}"}
        )

    @contextlib.asynccontextmanager
    async def _stream(
        self, path: str, params: dict | None = None, method: str = "GET"
    ) -> AsyncIterator[httpx.Response]:
        url = f"{DRIVE_API}{path}"
        _guard(method, url)
        resp = await self._open(url, params)
        try:
            yield resp
        finally:
            await resp.aclose()

    async def _write(
        self,
        method: str,
        url: str,
        *,
        params: dict | None = None,
        content: bytes | None = None,
        content_type: str | None = None,
        json_body: dict | None = None,
    ) -> dict:
        """Send one allow-listed write for an account on the write tier.

        Both checks run before a token is minted. A 401 is replayed once with a fresh
        token (Google did not act on it); nothing else is ever sent twice here.
        """
        require_write_rule(method, httpx.URL(url, params=params))
        ensure_writable(self.creds.store.get(self.alias))
        headers = {"Accept": "application/json"}
        kwargs: dict = {"params": params}
        if json_body is not None:
            kwargs["json"] = json_body
        else:
            kwargs["content"] = content or b""
            headers["Content-Type"] = content_type or "application/octet-stream"
        token = await self.creds.access_token(self.alias)
        headers["Authorization"] = f"Bearer {token}"
        try:
            return await self.http.write_json(method, url, headers=headers, **kwargs)
        except ApiError as exc:
            if exc.status != 401:
                raise
        token = await self.creds.access_token(self.alias, force=True)
        headers["Authorization"] = f"Bearer {token}"
        return await self.http.write_json(method, url, headers=headers, **kwargs)

    # -- metadata ------------------------------------------------------------
    async def about(self) -> dict:
        return await self._get(
            "/about", {"fields": "user(displayName,emailAddress),storageQuota(limit,usage)"}
        )

    async def list_files(
        self,
        q: str,
        page_token: str | None = None,
        page_size: int | None = None,
        all_drives: bool = True,
        order_by: str | None = None,
        drive_id: str | None = None,
    ) -> dict:
        params: dict = {
            "q": q,
            "pageSize": page_size or SETTINGS.page_size,
            "fields": f"nextPageToken,incompleteSearch,files({FILE_LIST_FIELDS})",
            "supportsAllDrives": "true",
        }
        if drive_id:
            params.update(corpora="drive", driveId=drive_id, includeItemsFromAllDrives="true")
        elif all_drives:
            params.update(corpora="allDrives", includeItemsFromAllDrives="true")
        if order_by:
            params["orderBy"] = order_by
        if page_token:
            params["pageToken"] = page_token
        return await self._get("/files", params)

    async def get_file(self, file_id: str, fields: str = FILE_FULL_FIELDS) -> dict:
        return await self._get(
            f"/files/{file_id}", {"fields": fields, "supportsAllDrives": "true"}
        )

    async def get_drive(self, drive_id: str) -> dict:
        return await self._get(f"/drives/{drive_id}", {"fields": "id,name"})

    async def list_drives(self, page_token: str | None = None) -> dict:
        params: dict = {"pageSize": 100, "fields": "nextPageToken,drives(id,name)"}
        if page_token:
            params["pageToken"] = page_token
        return await self._get("/drives", params)

    async def doc_revision(self, doc_id: str) -> dict:
        """A Google Doc's current revision id (documents.get), read before an edit."""
        url = f"{DOCS_API}/documents/{doc_id}"
        _docs_guard(url)
        return await self._get_url(url, {"fields": "documentId,revisionId,title"})

    # -- content -------------------------------------------------------------
    def export(self, file_id: str, mime: str):
        """Stream a Google-native file converted to `mime` (files.export)."""
        return self._stream(f"/files/{file_id}/export", {"mimeType": mime})

    def media(self, file_id: str):
        """Stream a stored file's bytes (files.get alt=media)."""
        return self._stream(f"/files/{file_id}", {"alt": "media", "supportsAllDrives": "true"})

    # -- writes (write tier only; see _write) --------------------------------
    async def create_file(
        self,
        name: str,
        parent_id: str,
        mime: str,
        data: bytes,
        target_mime: str | None = None,
    ) -> dict:
        """Add one new file to a folder. `target_mime` asks Drive to convert it."""
        metadata: dict = {"name": name, "parents": [parent_id]}
        if target_mime:
            metadata["mimeType"] = target_mime
        body, content_type = _multipart(metadata, mime or "application/octet-stream", data)
        return await self._write(
            "POST",
            f"{UPLOAD_API}/files",
            params={"uploadType": "multipart", "supportsAllDrives": "true",
                    "fields": WRITE_FIELDS},
            content=body,
            content_type=content_type,
        )

    async def replace_content(self, file_id: str, mime: str, data: bytes) -> dict:
        """Give an existing file new bytes. Its name, folder and sharing stay as they are."""
        return await self._write(
            "PATCH",
            f"{UPLOAD_API}/files/{file_id}",
            params={"uploadType": "media", "supportsAllDrives": "true", "fields": WRITE_FIELDS},
            content=data,
            content_type=mime or "application/octet-stream",
        )

    async def doc_replace_text(
        self, doc_id: str, find: str, replace: str, match_case: bool, revision_id: str
    ) -> dict:
        """Replace text in a Google Doc, only if it is still at `revision_id`."""
        body = {
            "requests": [
                {
                    "replaceAllText": {
                        "containsText": {"text": find, "matchCase": bool(match_case)},
                        "replaceText": replace,
                    }
                }
            ],
            "writeControl": {"requiredRevisionId": revision_id},
        }
        return await self._write(
            "POST", f"{DOCS_API}/documents/{doc_id}:batchUpdate", json_body=body
        )
