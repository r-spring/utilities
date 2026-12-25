"""Per-account Gmail API surface: read, draft create/update, and (opt-in) labels/filters.

Default writes are POST/PUT under /drafts. Calls flagged `manage=True` may also hit
an exact allow-list: create label, modify labels, create/delete filters. Calls
flagged `send=True` may hit exactly drafts.send (send a saved draft); the aggregator
sets it only for accounts the human switched on with `multigmail auth send`. No
method composes-and-sends, trashes or deletes mail, and tests/test_no_send.py greps
this package so another send path cannot be added quietly.

Every call goes through `_call`, which attaches a freshly minted access token and,
on a 401, refreshes once and retries. That single retry is what turns an expired
token into a non-event instead of a re-authorization prompt.
"""

from __future__ import annotations

import re

from .config import GMAIL_API, SETTINGS
from .credentials import CredentialManager
from .errors import ApiError, ForbiddenOperation
from .http import HttpClient
from .parse import SUMMARY_HEADERS

# Labels that would trash or spam mail. Never added, by any tool or filter.
NEVER_ADD = frozenset({"TRASH", "SPAM"})

_MANAGE_WRITES = re.compile(
    r"POST /labels|POST /messages/batchModify|POST /(messages|threads)/[A-Za-z0-9_-]+/modify"
    r"|POST /settings/filters|DELETE /settings/filters/[A-Za-z0-9_-]+"
)


# The one send endpoint the connector may reach: drafts.send, which sends a draft
# that already exists. messages.send (compose-and-send in one step) stays refused.
_SEND_DRAFT = "POST /drafts/send"


def _guard(method: str, path: str, manage: bool = False, send: bool = False) -> None:
    """Allow reads anywhere and writes only to create/update drafts.

    `manage=True` additionally allows the label/filter endpoints in _MANAGE_WRITES.
    `send=True` additionally allows exactly drafts.send (the opt-in send tier).
    """
    bare = path.split("?")[0].rstrip("/")
    if bare.rsplit("/", 1)[-1].lower() == "send":
        if send and f"{method.upper()} {bare}" == _SEND_DRAFT:
            return
        raise ForbiddenOperation(
            "only a saved draft can be sent, through gmail_send_draft on a send-enabled account"
        )
    method = method.upper()
    if method == "GET":
        return
    if (method == "POST" and bare == "/drafts") or (
        method == "PUT" and bare.startswith("/drafts/") and bare.count("/") == 2
    ):
        return
    if manage and _MANAGE_WRITES.fullmatch(f"{method} {bare}"):
        return
    raise ForbiddenOperation(f"{method} {bare} is outside the read + draft surface")


def refuse_trash_spam(label_ids) -> None:
    bad = NEVER_ADD & {str(x).strip().upper() for x in label_ids or ()}
    if bad:
        raise ForbiddenOperation(
            f"adding {', '.join(sorted(bad))} is refused: this connector never trashes "
            "or spams mail"
        )


class GmailClient:
    def __init__(self, alias: str, creds: CredentialManager, http: HttpClient):
        self.alias = alias
        self.creds = creds
        self.http = http

    async def _call(
        self, method: str, path: str, manage: bool = False, send: bool = False, **kwargs
    ) -> dict:
        _guard(method, path, manage, send)
        token = await self.creds.access_token(self.alias)
        url = f"{GMAIL_API}/users/me{path}"
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        try:
            return await self.http.request_json(method, url, headers=headers, **kwargs)
        except ApiError as exc:
            if exc.status != 401:
                raise
        # Token rejected mid-flight: mint a new one and replay exactly once.
        token = await self.creds.access_token(self.alias, rejected=token)
        headers["Authorization"] = f"Bearer {token}"
        return await self.http.request_json(method, url, headers=headers, **kwargs)

    # -- profile / labels ----------------------------------------------------
    async def profile(self) -> dict:
        return await self._call("GET", "/profile")

    async def labels(self) -> list[dict]:
        data = await self._call("GET", "/labels")
        return data.get("labels", [])

    # -- listing -------------------------------------------------------------
    async def list_messages(
        self,
        query: str | None = None,
        page_token: str | None = None,
        max_results: int | None = None,
        label_ids: list[str] | None = None,
        include_spam_trash: bool = False,
    ) -> dict:
        params: dict = {"maxResults": max_results or SETTINGS.page_size}
        if query:
            params["q"] = query
        if page_token:
            params["pageToken"] = page_token
        if label_ids:
            params["labelIds"] = label_ids
        if include_spam_trash:
            params["includeSpamTrash"] = "true"
        return await self._call("GET", "/messages", params=params)

    async def list_threads(
        self,
        query: str | None = None,
        page_token: str | None = None,
        max_results: int | None = None,
        label_ids: list[str] | None = None,
        include_spam_trash: bool = False,
    ) -> dict:
        params: dict = {"maxResults": max_results or SETTINGS.page_size}
        if query:
            params["q"] = query
        if page_token:
            params["pageToken"] = page_token
        if label_ids:
            params["labelIds"] = label_ids
        if include_spam_trash:
            params["includeSpamTrash"] = "true"
        return await self._call("GET", "/threads", params=params)

    # -- fetching ------------------------------------------------------------
    async def get_message(
        self,
        message_id: str,
        fmt: str = "metadata",
        metadata_headers: list[str] | tuple[str, ...] | None = None,
    ) -> dict:
        params: dict = {"format": fmt}
        if fmt == "metadata":
            params["metadataHeaders"] = list(metadata_headers or SUMMARY_HEADERS)
        return await self._call("GET", f"/messages/{message_id}", params=params)

    async def get_thread(self, thread_id: str, fmt: str = "full") -> dict:
        params: dict = {"format": fmt}
        if fmt == "metadata":
            params["metadataHeaders"] = list(SUMMARY_HEADERS)
        return await self._call("GET", f"/threads/{thread_id}", params=params)

    async def get_raw(self, message_id: str) -> dict:
        return await self._call("GET", f"/messages/{message_id}", params={"format": "raw"})

    async def get_attachment(self, message_id: str, attachment_id: str) -> dict:
        return await self._call(
            "GET", f"/messages/{message_id}/attachments/{attachment_id}"
        )

    # -- drafts (the only write surface; never sends) -------------------------
    @staticmethod
    def _draft_body(raw_b64url: str, thread_id: str | None) -> dict:
        message: dict = {"raw": raw_b64url}
        if thread_id:
            message["threadId"] = thread_id
        return {"message": message}

    async def create_draft(self, raw_b64url: str, thread_id: str | None = None) -> dict:
        return await self._call("POST", "/drafts", json=self._draft_body(raw_b64url, thread_id))

    async def update_draft(
        self, draft_id: str, raw_b64url: str, thread_id: str | None = None
    ) -> dict:
        body = {"id": draft_id, **self._draft_body(raw_b64url, thread_id)}
        return await self._call("PUT", f"/drafts/{draft_id}", json=body)

    async def list_drafts(
        self, page_token: str | None = None, max_results: int | None = None
    ) -> dict:
        params: dict = {"maxResults": max_results or SETTINGS.page_size}
        if page_token:
            params["pageToken"] = page_token
        return await self._call("GET", "/drafts", params=params)

    async def get_draft(self, draft_id: str, fmt: str = "metadata") -> dict:
        return await self._call("GET", f"/drafts/{draft_id}", params={"format": fmt})

    # -- send tier: send one existing draft (opt-in per account) ---------------
    async def send_draft(self, draft_id: str) -> dict:
        return await self._call("POST", "/drafts/send", send=True, json={"id": draft_id})

    # -- manage tier: labels + filters (never trash, spam, forward or delete mail) --
    async def create_label(
        self, name: str, label_list_visibility: str, message_list_visibility: str
    ) -> dict:
        body = {
            "name": name,
            "labelListVisibility": label_list_visibility,
            "messageListVisibility": message_list_visibility,
        }
        return await self._call("POST", "/labels", manage=True, json=body)

    async def modify(
        self, kind: str, item_id: str, add: list[str], remove: list[str]
    ) -> dict:
        """messages.modify or threads.modify (`kind` = "messages" | "threads")."""
        refuse_trash_spam(add)
        if kind not in ("messages", "threads"):
            raise ValueError(f"bad kind {kind!r}")
        body = {"addLabelIds": add, "removeLabelIds": remove}
        return await self._call("POST", f"/{kind}/{item_id}/modify", manage=True, json=body)

    async def batch_modify(self, ids: list[str], add: list[str], remove: list[str]) -> dict:
        refuse_trash_spam(add)
        body = {"ids": ids, "addLabelIds": add, "removeLabelIds": remove}
        return await self._call("POST", "/messages/batchModify", manage=True, json=body)

    async def list_filters(self) -> list[dict]:
        data = await self._call("GET", "/settings/filters")
        return data.get("filter", []) or []

    async def create_filter(self, criteria: dict, action: dict) -> dict:
        if "forward" in action:
            raise ForbiddenOperation("forwarding filters are refused")
        refuse_trash_spam(action.get("addLabelIds"))
        body = {"criteria": criteria, "action": action}
        return await self._call("POST", "/settings/filters", manage=True, json=body)

    async def delete_filter(self, filter_id: str) -> dict:
        return await self._call("DELETE", f"/settings/filters/{filter_id}", manage=True)
