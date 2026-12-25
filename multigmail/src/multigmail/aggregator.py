"""Fan-out across mailboxes.

The unit of work is a k-way merge: Gmail returns each account's results already
newest-first, so we hydrate lazily and always emit the globally newest unemitted
message. That gives an exact chronological merge without fetching every account's
full result set, and it survives pagination because the partially consumed state
is parked in the cursor store.

One account failing (revoked grant, quota, outage) degrades that account only; the
rest of the search still returns, with the failure reported alongside the hits.
"""

from __future__ import annotations

import asyncio
import mimetypes
import re
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path

from .compose import (
    add_attachments,
    build_message,
    encode_raw,
    forward_subject,
    forwarded_block,
    normalize_addresses,
    reply_subject,
)
from .config import (
    COMPOSE_SCOPE,
    CONTACTS_READONLY_SCOPE,
    MODIFY_SCOPE,
    SETTINGS,
    SETTINGS_BASIC_SCOPE,
    attach_roots,
)
from .credentials import CredentialManager
from .cursors import CursorStore
from .errors import (
    ApiError,
    AuthError,
    BadRequest,
    ContactsNotEnabled,
    DraftsNotEnabled,
    ForbiddenOperation,
    ManageNotEnabled,
    MultiGmailError,
    SendNotEnabled,
    TooLarge,
)
from .gmail import GmailClient, refuse_trash_spam
from .http import HttpClient
from .parse import (
    b64url_decode,
    extract_body,
    headers_of,
    iso_date,
    make_uid,
    sort_key,
    split_uid,
    summarize,
)
from .people import PeopleClient
from .store import DELEGATED, Account, AccountStore

_DRAFT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,200}$")


def local_attachments(paths: str | list[str] | None) -> list[tuple[str, str, bytes]]:
    """Read local files for a draft, only from `config.attach_roots()`.

    Refused: anything outside the roots (after resolving links), hidden files or
    folders under a root, non-files, and more than _FORWARD_TOTAL_CAP in total.
    """
    if not paths:
        return []
    items = [paths] if isinstance(paths, str) else list(paths)
    roots = attach_roots()
    files: list[tuple[str, str, bytes]] = []
    total = 0
    for item in items:
        if not isinstance(item, str) or not item.strip():
            raise ValueError("attachments: each entry must be a file path")
        path = Path(item).expanduser()
        try:
            resolved = path.resolve(strict=True)
        except OSError as exc:
            raise ValueError(f"attachments: {item!r} not found") from exc
        root = next((r for r in roots if resolved.is_relative_to(r)), None)
        if root is None:
            raise ValueError(
                f"attachments: {item!r} is outside the allowed folders "
                f"({', '.join(str(r) for r in roots)}; set MULTIGMAIL_ATTACH_ROOTS)"
            )
        if any(part.startswith(".") for part in resolved.relative_to(root).parts):
            raise ValueError(f"attachments: {item!r} is a hidden file or in a hidden folder")
        if not resolved.is_file():
            raise ValueError(f"attachments: {item!r} is not a regular file")
        size = resolved.stat().st_size
        total += size
        if size > SETTINGS.max_attachment_bytes or total > _FORWARD_TOTAL_CAP:
            raise TooLarge(
                f"attachments total over {_FORWARD_TOTAL_CAP // 1_000_000} MB "
                "(Gmail refuses messages over 25 MB)"
            )
        mime = mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
        files.append((resolved.name, mime, resolved.read_bytes()))
    return files
# Gmail's message limit is 25 MB including base64 overhead; stay under it.
_FORWARD_TOTAL_CAP = 18_000_000


def _human_size(n: int) -> str:
    return f"{n / 1_000_000:.1f} MB" if n >= 1_000_000 else f"{max(1, n // 1000)} KB"
_REPLY_HEADERS = ("Subject", "Message-ID", "References")
# System labels resolved by name (their Gmail ids equal their names).
_SYSTEM_LABELS = frozenset({"INBOX", "UNREAD", "STARRED", "IMPORTANT", "SPAM", "TRASH"})
_FILTER_CRITERIA = frozenset(
    {"from", "to", "subject", "query", "negatedQuery", "hasAttachment", "size", "sizeComparison"}
)
_FILTER_ACTIONS = frozenset({"addLabels", "removeLabels", "addLabelIds", "removeLabelIds"})
_MAX_MODIFY = 100


@dataclass
class _AccountCursor:
    """Partially consumed result stream for one mailbox."""

    alias: str
    ids: deque = field(default_factory=deque)
    hydrated: deque = field(default_factory=deque)
    page_token: str | None = None
    started: bool = False
    exhausted: bool = False
    # Hydration failures not yet reported; drained into errors[] by search().
    errors: list = field(default_factory=list)

    @property
    def done(self) -> bool:
        """True when this mailbox can contribute nothing further.

        A started account whose last page carried no nextPageToken is finished
        even before `_refill` runs again -- checking that here keeps `search`
        from handing back a cursor that would yield an empty page.
        """
        if self.hydrated or self.ids:
            return False
        return self.exhausted or (self.started and not self.page_token)


@dataclass
class _MergeState:
    kind: str  # "messages" | "threads"
    query: str | None
    label_ids: list[str] | None
    include_spam_trash: bool
    cursors: dict[str, _AccountCursor]
    # format=metadata carries headers only -- no parts, no body. Bodies and
    # attachment names need format=full, so the cursor records which one it hydrates.
    full: bool = False


class MultiGmail:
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
        self._clients: dict[str, GmailClient] = {}
        self._people: dict[str, PeopleClient] = {}
        self._global_sem = asyncio.Semaphore(SETTINGS.global_concurrency)
        self._account_sems: dict[str, asyncio.Semaphore] = {}

    # -- plumbing ------------------------------------------------------------
    def client(self, alias: str) -> GmailClient:
        if alias not in self._clients:
            self._clients[alias] = GmailClient(alias, self.creds, self.http)
        return self._clients[alias]

    def people(self, alias: str) -> PeopleClient:
        if alias not in self._people:
            self._people[alias] = PeopleClient(alias, self.creds, self.http)
        return self._people[alias]

    def _sem(self, alias: str) -> asyncio.Semaphore:
        if alias not in self._account_sems:
            self._account_sems[alias] = asyncio.Semaphore(SETTINGS.per_account_concurrency)
        return self._account_sems[alias]

    async def _guarded(self, alias: str, coro_factory):
        async with self._global_sem, self._sem(alias):
            return await coro_factory()

    @staticmethod
    def _err(alias: str, exc: Exception) -> dict:
        if isinstance(exc, MultiGmailError):
            return {"acct": alias, **exc.as_dict()}
        return {"acct": alias, "code": exc.__class__.__name__, "message": str(exc)}

    # -- search --------------------------------------------------------------
    async def search(
        self,
        query: str | None = None,
        accounts: list[str] | None = None,
        limit: int = 25,
        cursor: str | None = None,
        include_body: bool = False,
        include_spam_trash: bool = False,
        label_ids: list[str] | None = None,
        kind: str = "messages",
        max_body_chars: int = 20_000,
    ) -> dict:
        limit = max(1, min(int(limit), 200))
        if cursor:
            state: _MergeState = self.cursors.take(cursor)
        else:
            selected: list[Account] = self.store.resolve(accounts)
            state = _MergeState(
                kind=kind,
                query=query,
                label_ids=label_ids,
                include_spam_trash=include_spam_trash,
                cursors={a.alias: _AccountCursor(alias=a.alias) for a in selected},
                full=include_body and kind == "messages",
            )
        if include_body and state.kind == "messages" and not state.full:
            # A cursor opened without bodies: re-fetch its already hydrated leftovers
            # in full rather than return them bodiless.
            state.full = True
            for cur in state.cursors.values():
                cur.ids.extendleft(reversed([item["id"] for item in cur.hydrated]))
                cur.hydrated.clear()

        errors: list[dict] = []
        results: list[dict] = []

        while len(results) < limit:
            # Refill every account that has nothing hydrated, concurrently.
            hungry = [c for c in state.cursors.values() if not c.hydrated and not c.done]
            if hungry:
                filled = await asyncio.gather(
                    *(self._refill(state, c) for c in hungry), return_exceptions=True
                )
                for cur, outcome in zip(hungry, filled, strict=True):
                    if isinstance(outcome, Exception):
                        cur.exhausted = True
                        cur.ids.clear()
                        errors.append(self._err(cur.alias, outcome))
                    errors.extend(cur.errors)
                    cur.errors.clear()

            candidates = [c for c in state.cursors.values() if c.hydrated]
            if not candidates:
                break
            newest = max(candidates, key=lambda c: sort_key(c.hydrated[0]))
            results.append(newest.hydrated.popleft())

        summaries = [
            self._render(state.kind, item, include_body, max_body_chars) for item in results
        ]
        more = any(not c.done for c in state.cursors.values())
        payload: dict = {
            "count": len(summaries),
            "accounts": sorted(state.cursors),
            "results": summaries,
        }
        if more:
            payload["cursor"] = self.cursors.put(state)
        if errors:
            payload["errors"] = errors
        return payload

    def _render(self, kind: str, item: dict, include_body: bool, max_chars: int) -> dict:
        alias = item["__alias"]
        if kind == "threads":
            return self._thread_summary(alias, item)
        return summarize(item, alias, include_body=include_body, max_chars=max_chars)

    async def _refill(self, state: _MergeState, cur: _AccountCursor) -> None:
        """Ensure `cur.hydrated` is non-empty, or mark the account exhausted."""
        while not cur.hydrated:
            if not cur.ids:
                if cur.started and not cur.page_token:
                    cur.exhausted = True
                    return
                await self._next_page(state, cur)
                if not cur.ids:
                    cur.exhausted = not cur.page_token
                    if cur.exhausted:
                        return
                    continue
            take = [cur.ids.popleft() for _ in range(min(SETTINGS.hydrate_chunk, len(cur.ids)))]
            fetched = await asyncio.gather(
                *(self._hydrate(state.kind, cur.alias, i, state.full) for i in take),
                return_exceptions=True,
            )
            failures: list[Exception] = []
            for item in fetched:
                if not isinstance(item, Exception):
                    cur.hydrated.append(item)
                elif isinstance(item, AuthError):
                    raise item  # the account itself is unusable; search() reports it
                elif isinstance(item, ApiError) and item.status == 404:
                    continue  # deleted between list and get: not an error
                else:
                    failures.append(item)
            if failures:
                if len(failures) == len(take):
                    # Nothing in the chunk was readable (quota, outage): stop this
                    # account rather than burn through every page failing.
                    raise failures[0]
                # Some messages were unreadable: keep the rest, but say so.
                err = self._err(cur.alias, failures[0])
                err["message"] = f"{len(failures)} message(s) skipped: {err['message']}"
                cur.errors.append(err)
            if not cur.hydrated and cur.exhausted:
                return

    async def _next_page(self, state: _MergeState, cur: _AccountCursor) -> None:
        client = self.client(cur.alias)
        lister = client.list_threads if state.kind == "threads" else client.list_messages
        data = await self._guarded(
            cur.alias,
            lambda: lister(
                query=state.query,
                page_token=cur.page_token,
                label_ids=state.label_ids,
                include_spam_trash=state.include_spam_trash,
            ),
        )
        cur.started = True
        key = "threads" if state.kind == "threads" else "messages"
        cur.ids.extend(item["id"] for item in data.get(key, []) or [])
        cur.page_token = data.get("nextPageToken")
        if not cur.page_token and not cur.ids:
            cur.exhausted = True

    async def _hydrate(self, kind: str, alias: str, item_id: str, full: bool = False) -> dict:
        client = self.client(alias)
        if kind == "threads":
            data = await self._guarded(alias, lambda: client.get_thread(item_id, fmt="metadata"))
        else:
            fmt = "full" if full else "metadata"
            data = await self._guarded(alias, lambda: client.get_message(item_id, fmt=fmt))
        data["__alias"] = alias
        if kind == "threads":
            messages = data.get("messages", []) or []
            data["internalDate"] = messages[-1].get("internalDate") if messages else "0"
        return data

    def _thread_summary(self, alias: str, thread: dict) -> dict:
        messages = thread.get("messages", []) or []
        last = messages[-1] if messages else {}
        first_head = headers_of((messages[0] if messages else {}).get("payload", {}) or {})
        last_head = headers_of(last.get("payload", {}) or {})
        senders: list[str] = []
        for msg in messages:
            sender = headers_of(msg.get("payload", {}) or {}).get("from")
            if sender and sender not in senders:
                senders.append(sender)
        labels = sorted({label for msg in messages for label in msg.get("labelIds", []) or []})
        record = {
            "uid": make_uid(alias, thread.get("id", "")),
            "acct": alias,
            "kind": "thread",
            "messages": len(messages),
            "date": iso_date(last.get("internalDate")),
            "subject": last_head.get("subject") or first_head.get("subject"),
            "participants": senders[:8],
            "snippet": last.get("snippet") or thread.get("snippet"),
            "labels": labels,
            "unread": "UNREAD" in labels,
        }
        return {k: v for k, v in record.items() if v not in (None, [], "")}

    # -- single-item reads ---------------------------------------------------
    async def get_message(self, uid: str, fmt: str = "full", max_body_chars: int = 50_000) -> dict:
        alias, message_id = split_uid(uid)
        self.store.get(alias)  # validates the alias, raises AccountNotFound
        data = await self.client(alias).get_message(message_id, fmt=fmt)
        if fmt == "raw":
            return {"uid": uid, "acct": alias, "raw": data.get("raw")}
        return summarize(data, alias, include_body=True, max_chars=max_body_chars)

    async def get_thread(self, uid: str, max_body_chars: int = 20_000) -> dict:
        alias, thread_id = split_uid(uid)
        self.store.get(alias)
        data = await self.client(alias).get_thread(thread_id, fmt="full")
        messages = data.get("messages", []) or []
        return {
            "uid": uid,
            "acct": alias,
            "count": len(messages),
            "subject": headers_of((messages[0] if messages else {}).get("payload", {}) or {}).get(
                "subject"
            ),
            "messages": [
                summarize(msg, alias, include_body=True, max_chars=max_body_chars)
                for msg in messages
            ],
        }

    async def get_attachment(self, uid: str, attachment_id: str) -> dict:
        alias, message_id = split_uid(uid)
        self.store.get(alias)
        data = await self.client(alias).get_attachment(message_id, attachment_id)
        cap = SETTINGS.max_attachment_bytes
        # Gmail reports decoded size; base64 is ~4/3 of it, so check both.
        if (data.get("size") or 0) > cap or len(data.get("data") or "") > cap * 4 // 3 + 4:
            raise TooLarge(
                f"attachment is {data.get('size')} bytes, over the "
                f"{cap}-byte limit (MULTIGMAIL_MAX_ATTACHMENT_BYTES)"
            )
        return {
            "uid": uid,
            "acct": alias,
            "size": data.get("size"),
            "data": data.get("data"),  # base64url, decode at the edge
        }

    # -- drafts (create/update only; nothing here can send) --------------------
    def _named_account(self, account: str | None, purpose: str) -> Account:
        name = (account or "").strip() if isinstance(account, str) else ""
        if not name or name.lower() == "all":
            raise ValueError(
                f"`account` is required for {purpose}: pass one alias or email, never 'all'"
            )
        return self.store.resolve([name])[0]

    def _draft_account(self, account: str | None) -> Account:
        acc = self._named_account(account, "drafts")
        if COMPOSE_SCOPE not in (acc.scopes or []):
            if acc.auth_type == DELEGATED:
                remedy = (
                    "grant gmail.compose to the service account in the Workspace admin "
                    "console, then run: multigmail auth delegate --service-account <sa.json> "
                    f"--subject {acc.email} --alias {acc.alias} --scopes "
                    "https://www.googleapis.com/auth/gmail.readonly,"
                    "https://www.googleapis.com/auth/userinfo.email,"
                    f"{COMPOSE_SCOPE}"
                )
            else:
                remedy = (
                    f"run: multigmail auth add --alias {acc.alias} --email {acc.email} "
                    "--reauth --drafts"
                )
            raise DraftsNotEnabled(
                f"account {acc.alias!r} is connected read-only; to allow draft creation, "
                + remedy
            )
        return acc

    async def save_draft(
        self,
        account: str,
        to: str | list[str] | None,
        subject: str,
        body: str,
        cc: str | list[str] | None = None,
        bcc: str | list[str] | None = None,
        html_body: str | None = None,
        reply_to_uid: str | None = None,
        draft_id: str | None = None,
        attachments: str | list[str] | None = None,
    ) -> dict:
        """Create (or, with draft_id, replace) one draft. Never sends."""
        acc = self._draft_account(account)
        files = local_attachments(attachments)
        if draft_id is not None and not _DRAFT_ID_RE.match(draft_id):
            raise ValueError(f"malformed draft_id {draft_id!r}")
        recipients = {
            "to": normalize_addresses(to, "to"),
            "cc": normalize_addresses(cc, "cc"),
            "bcc": normalize_addresses(bcc, "bcc"),
        }
        client = self.client(acc.alias)
        thread_id = in_reply_to = references = None

        if reply_to_uid:
            alias, message_id = split_uid(reply_to_uid)
            if alias != acc.alias:
                raise ValueError(
                    f"reply_to_uid {reply_to_uid!r} belongs to account {alias!r}, "
                    f"not {acc.alias!r}; a reply draft must live in the same mailbox"
                )
            original = await client.get_message(
                message_id, fmt="metadata", metadata_headers=_REPLY_HEADERS
            )
            hdrs = headers_of(original.get("payload") or {})
            thread_id = original.get("threadId")
            in_reply_to = hdrs.get("message-id") or None
            refs = (hdrs.get("references") or "").split()
            if in_reply_to and in_reply_to not in refs:
                refs.append(in_reply_to)
            references = " ".join(refs) or None
            subject = reply_subject(subject or hdrs.get("subject", ""))
        elif draft_id is not None:
            # Replacing a draft without reply_to_uid keeps its thread and reply headers,
            # so an edited reply draft does not fall out of its conversation.
            existing = await client.get_draft(draft_id, fmt="metadata")
            message = existing.get("message") or {}
            hdrs = headers_of(message.get("payload") or {})
            thread_id = message.get("threadId")
            in_reply_to = hdrs.get("in-reply-to") or None
            references = hdrs.get("references") or None

        msg = build_message(
            acc.email,
            recipients["to"],
            subject,
            body,
            cc=recipients["cc"],
            bcc=recipients["bcc"],
            html_body=html_body,
            in_reply_to=in_reply_to,
            references=references,
        )
        add_attachments(msg, files)
        raw = encode_raw(msg)
        if draft_id is not None:
            data = await client.update_draft(draft_id, raw, thread_id)
        else:
            data = await client.create_draft(raw, thread_id)
        saved = data.get("message") or {}
        return {
            "ok": True,
            "acct": acc.alias,
            "draft_id": data.get("id"),
            "message_id": saved.get("id"),
            "thread": saved.get("threadId"),
            "attachments": [f"{name} ({_human_size(len(data))})" for name, _, data in files],
            "web_link": f"https://mail.google.com/mail/u/{acc.email}/#drafts",
        }

    # -- forward: build a forward as a draft + a fixed-format preview for approval --
    async def forward_prepare(
        self,
        uid: str,
        to: str | list[str],
        cc: str | list[str] | None = None,
        note: str | None = None,
    ) -> dict:
        """Save a forward of message `uid` as a draft in the same mailbox. Never sends.

        Returns `preview`: code-built text with the recipients, the note, the
        attachment list and the ENTIRE original email, for the assistant to show
        the human verbatim before anything is sent.
        """
        alias, message_id = split_uid(uid)
        acc = self._draft_account(alias)
        recipients = normalize_addresses(to, "to")
        if not recipients:
            raise ValueError("`to` is required: who should the email be forwarded to?")
        cc_list = normalize_addresses(cc, "cc")
        client = self.client(acc.alias)
        original = await client.get_message(message_id, fmt="full")
        payload = original.get("payload") or {}
        hdrs = headers_of(payload)
        extracted = extract_body(payload, max_chars=10_000_000)
        body = extracted["body"]

        files: list[tuple[str, str, bytes]] = []
        total = 0
        for att in extracted["attachments"]:
            data = await self.get_attachment(uid, att["id"])  # enforces the per-file cap
            raw = b64url_decode(data.get("data") or "")
            total += len(raw)
            if total > _FORWARD_TOTAL_CAP:
                raise TooLarge(
                    f"attachments total over {_FORWARD_TOTAL_CAP // 1_000_000} MB; "
                    "forward it from Gmail instead"
                )
            files.append((att["name"], att["mime"], raw))

        subject = forward_subject(hdrs.get("subject", ""))
        note_text = (note or "").strip()
        text = (note_text + "\n\n" if note_text else "") + forwarded_block(hdrs, body)
        msg = build_message(acc.email, recipients, subject, text, cc=cc_list)
        add_attachments(msg, files)
        draft = await client.create_draft(encode_raw(msg))

        att_line = ", ".join(
            f"{name} ({_human_size(len(raw))})" for name, _, raw in files
        ) or "(none)"
        preview = "\n".join(
            [
                "=============== FORWARD - WAITING FOR YOUR YES OR NO ===============",
                f"Sending from: {acc.email}",
                f"Forward to:   {', '.join(recipients)}",
                f"Cc:           {', '.join(cc_list) or '(none)'}",
                f"Subject:      {subject}",
                f"Attachments:  {att_line}",
                "Your note:    " + (note_text or "(none)"),
                "",
                "------------------- THE EMAIL BEING FORWARDED, IN FULL -------------------",
                f"From:    {hdrs.get('from', '')}",
                f"Date:    {hdrs.get('date', '')}",
                f"To:      {hdrs.get('to', '')}",
                f"Cc:      {hdrs.get('cc', '') or '(none)'}",
                f"Subject: {hdrs.get('subject', '')}",
                "",
                body or "(this email has no text body)",
                "------------------------- END OF FORWARDED EMAIL -------------------------",
                "",
                f"Forward this to {', '.join(recipients)}? Answer yes or no.",
                "======================================================================",
            ]
        )
        return {
            "ok": True,
            "acct": acc.alias,
            "draft_id": draft.get("id"),
            "to": recipients,
            "cc": cc_list,
            "subject": subject,
            "attachments": [name for name, _, _ in files],
            "preview": preview,
            "assistant_must": (
                "Print `preview` to the human exactly as given, in full, in a code block, "
                "with nothing cut. Then stop and wait. Call gmail_send_draft with this "
                "draft_id only after the human answers yes in their own words. On no, "
                "leave the draft and say so."
            ),
        }

    # -- send tier: send one saved draft (opt-in per account, set by the human) ----
    async def send_draft(self, account: str, draft_id: str) -> dict:
        """Send an existing draft. Refused unless the account is send-enabled."""
        acc = self._draft_account(account)
        if not acc.send_enabled:
            raise SendNotEnabled(
                f"account {acc.alias!r} is not send-enabled. Only the human can switch it "
                f"on, in a terminal: multigmail auth send {acc.alias} --on"
            )
        if not isinstance(draft_id, str) or not _DRAFT_ID_RE.match(draft_id):
            raise ValueError(f"malformed draft_id {draft_id!r}")
        client = self.client(acc.alias)
        # Read the draft first so the result names who it went to; a missing draft
        # fails here (404) before anything is sent.
        draft = await client.get_draft(draft_id, fmt="metadata")
        hdrs = headers_of((draft.get("message") or {}).get("payload") or {})
        sent = await client.send_draft(draft_id)
        return {
            "ok": True,
            "acct": acc.alias,
            "sent": True,
            "draft_id": draft_id,
            "message_id": sent.get("id"),
            "thread": sent.get("threadId"),
            "to": hdrs.get("to"),
            "cc": hdrs.get("cc"),
            "subject": hdrs.get("subject"),
        }

    # -- manage tier: labels + filters (never sends, trashes, spams or deletes mail) --
    @staticmethod
    def _require_manage(acc: Account) -> Account:
        if {MODIFY_SCOPE, SETTINGS_BASIC_SCOPE} <= set(acc.scopes or []):
            return acc
        if acc.auth_type == DELEGATED:
            # ponytail: manage tier is OAuth-only; add `delegate --manage` if a domain needs it.
            remedy = "the manage tier is not available for delegated accounts"
        else:
            remedy = (
                f"run: multigmail auth add --alias {acc.alias} --email {acc.email} "
                "--reauth --manage"
            )
        raise ManageNotEnabled(
            f"account {acc.alias!r} is not connected with the manage tier "
            f"(gmail.modify + gmail.settings.basic); to allow labels and filters, {remedy}"
        )

    def _manage_account(self, account: str | None) -> Account:
        return self._require_manage(self._named_account(account, "labels and filters"))

    async def _label_table(self, alias: str) -> tuple[dict[str, str], dict[str, str]]:
        """(lookup -> id, id -> name). Lookup keys are exact ids and casefolded names."""
        lookup: dict[str, str] = {}
        names: dict[str, str] = {}
        for lab in await self.client(alias).labels():
            names[lab["id"]] = lab.get("name") or lab["id"]
            lookup[lab["id"]] = lab["id"]
            lookup.setdefault(names[lab["id"]].casefold(), lab["id"])
        return lookup, names

    async def _resolve_labels(
        self, alias: str, wanted: list[str], table: dict | None = None
    ) -> tuple[list[str], list[str]]:
        """Map label names/ids to ids. Returns (ids, names that do not exist yet)."""
        ids: list[str] = []
        missing: list[str] = []
        for raw in wanted:
            name = str(raw).strip()
            if not name:
                raise ValueError("empty label name")
            if name.upper() in _SYSTEM_LABELS:
                ids.append(name.upper())
                continue
            if table is None:
                table, _ = await self._label_table(alias)
            hit = table.get(name) or table.get(name.casefold())
            if hit:
                ids.append(hit)
            else:
                missing.append(name)
        return ids, missing

    async def create_label(
        self,
        account: str,
        name: str,
        label_list_visibility: str = "labelShow",
        message_list_visibility: str = "show",
    ) -> dict:
        acc = self._manage_account(account)
        name = (name or "").strip()
        if not name:
            raise ValueError("label `name` is required")
        lookup, names = await self._label_table(acc.alias)
        found = lookup.get(name) or lookup.get(name.casefold())
        if found:
            return {"ok": True, "acct": acc.alias, "id": found, "name": names[found],
                    "existed": True}
        data = await self.client(acc.alias).create_label(
            name, label_list_visibility, message_list_visibility
        )
        return {"ok": True, "acct": acc.alias, "id": data.get("id"), "name": data.get("name")}

    async def modify_labels(
        self,
        uids: list[str],
        add: list[str] | None = None,
        remove: list[str] | None = None,
        threads: bool = False,
    ) -> dict:
        """Apply/remove labels on message (or, with threads=True, thread) uids.

        Every refusal happens before the first write: TRASH/SPAM in `add`, any alias
        without the manage tier, malformed uids, unknown labels.
        """
        add, remove = list(add or []), list(remove or [])
        if isinstance(uids, str):
            uids = [uids]
        uids = list(dict.fromkeys(uids or []))
        if not uids:
            raise ValueError("`uids` is required")
        if len(uids) > _MAX_MODIFY:
            raise ValueError(f"at most {_MAX_MODIFY} uids per call; got {len(uids)}")
        if not add and not remove:
            raise ValueError("pass labels to `add` and/or `remove`")
        refuse_trash_spam(add)

        groups: dict[str, list[tuple[str, str]]] = {}
        for uid in uids:
            alias, item_id = split_uid(uid)
            if not _DRAFT_ID_RE.match(item_id):
                raise ValueError(f"malformed uid {uid!r}")
            groups.setdefault(alias, []).append((uid, item_id))
        accounts = {alias: self._require_manage(self.store.get(alias)) for alias in groups}

        needs_table = any(str(x).strip().upper() not in _SYSTEM_LABELS for x in add + remove)
        plan: dict[str, tuple[list[str], list[str]]] = {}
        for alias in accounts:
            table = (await self._label_table(alias))[0] if needs_table else None
            add_ids, add_missing = await self._resolve_labels(alias, add, table)
            remove_ids, remove_missing = await self._resolve_labels(alias, remove, table)
            if add_missing or remove_missing:
                raise ValueError(
                    f"unknown label(s) in {alias!r}: {', '.join(add_missing + remove_missing)}"
                    "; create them first with gmail_create_label"
                )
            plan[alias] = (add_ids, remove_ids)

        async def apply(alias: str) -> None:
            client = self.client(alias)
            add_ids, remove_ids = plan[alias]
            items = groups[alias]
            if threads:
                await asyncio.gather(*(
                    self._guarded(alias, lambda i=item_id: client.modify(
                        "threads", i, add_ids, remove_ids))
                    for _, item_id in items
                ))
            else:
                await client.batch_modify([i for _, i in items], add_ids, remove_ids)

        outcomes = await asyncio.gather(*(apply(a) for a in groups), return_exceptions=True)
        results: list[dict] = []
        for alias, outcome in zip(groups, outcomes, strict=True):
            for uid, _ in groups[alias]:
                if isinstance(outcome, Exception):
                    results.append({"uid": uid, "ok": False, **self._err(alias, outcome)})
                else:
                    results.append({"uid": uid, "ok": True})
        return {
            "ok": all(r["ok"] for r in results),
            "level": "threads" if threads else "messages",
            "added": add,
            "removed": remove,
            "results": results,
        }

    async def list_filters(self, account: str) -> dict:
        acc = self._manage_account(account)
        filters = await self.client(acc.alias).list_filters()
        _, names = await self._label_table(acc.alias)
        rows = []
        for f in filters:
            action = dict(f.get("action") or {})
            for src, dst in (("addLabelIds", "addLabels"), ("removeLabelIds", "removeLabels")):
                if src in action:
                    action[dst] = [names.get(i, i) for i in action.pop(src)]
            rows.append({"id": f.get("id"), "criteria": f.get("criteria") or {},
                         "action": action})
        return {"ok": True, "acct": acc.alias, "count": len(rows), "filters": rows}

    async def create_filter(self, account: str, criteria: dict, action: dict) -> dict:
        criteria, action = dict(criteria or {}), dict(action or {})
        if "forward" in action:
            raise ForbiddenOperation("forwarding filters are refused by this connector")
        acc = self._manage_account(account)
        if not criteria:
            raise ValueError("`criteria` is required")
        bad = set(criteria) - _FILTER_CRITERIA
        if bad:
            raise ValueError(f"unsupported criteria keys {sorted(bad)}; allowed: "
                             f"{sorted(_FILTER_CRITERIA)}")
        bad = set(action) - _FILTER_ACTIONS
        if bad:
            raise ValueError(f"unsupported action keys {sorted(bad)}; allowed: "
                             f"{sorted(_FILTER_ACTIONS)}")
        add = [*action.get("addLabels", []), *action.get("addLabelIds", [])]
        remove = [*action.get("removeLabels", []), *action.get("removeLabelIds", [])]
        if not add and not remove:
            raise ValueError("`action` needs addLabels and/or removeLabels")
        refuse_trash_spam(add)

        table, _ = await self._label_table(acc.alias)
        add_ids, add_missing = await self._resolve_labels(acc.alias, add, table)
        remove_ids, remove_missing = await self._resolve_labels(acc.alias, remove, table)
        if remove_missing:
            raise ValueError(f"unknown label(s) to remove: {', '.join(remove_missing)}")
        # ponytail: user labels recognised by Gmail's "Label_" id prefix.
        user_labels = [i for i in add_ids if i.startswith("Label_")] + add_missing
        if len(user_labels) > 1:
            raise ValueError(
                "Gmail allows at most one user label in addLabels per filter; got "
                f"{len(user_labels)}. Create one filter per label instead."
            )
        client = self.client(acc.alias)
        for name in add_missing:
            created = await client.create_label(name, "labelShow", "show")
            add_ids.append(created["id"])
        body_action = {}
        if add_ids:
            body_action["addLabelIds"] = add_ids
        if remove_ids:
            body_action["removeLabelIds"] = remove_ids
        data = await client.create_filter(criteria, body_action)
        return {"ok": True, "acct": acc.alias, "id": data.get("id"),
                "criteria": data.get("criteria"), "action": data.get("action"),
                "created_labels": add_missing}

    async def delete_filter(self, account: str, filter_id: str) -> dict:
        acc = self._manage_account(account)
        if not _DRAFT_ID_RE.match(filter_id or ""):
            raise ValueError(f"malformed filter_id {filter_id!r}")
        await self.client(acc.alias).delete_filter(filter_id)
        return {"ok": True, "acct": acc.alias, "deleted": filter_id}

    # -- fleet-wide metadata -------------------------------------------------
    async def labels(self, accounts: list[str] | None = None) -> dict:
        selected = self.store.resolve(accounts)
        out: dict = {"accounts": {}, "errors": []}

        async def one(acc: Account):
            return acc.alias, await self.client(acc.alias).labels()

        gathered = await asyncio.gather(
            *(one(acc) for acc in selected), return_exceptions=True
        )
        for acc, outcome in zip(selected, gathered, strict=True):
            if isinstance(outcome, Exception):
                out["errors"].append(self._err(acc.alias, outcome))
                continue
            _, labels = outcome
            out["accounts"][acc.alias] = [
                {"id": label["id"], "name": label.get("name"), "type": label.get("type")}
                for label in labels
            ]
        if not out["errors"]:
            del out["errors"]
        return out

    # -- contacts (read-only, opt-in per account) -----------------------------
    async def contacts_search(
        self, query: str, accounts: list[str] | None = None, limit: int = 10
    ) -> dict:
        """Search Google Contacts. Omit `accounts` to search every account granted contacts.

        A named account without the contacts grant is reported in errors[] with the
        re-consent command; it is not skipped silently.
        """
        query = (query or "").strip()
        if not query:
            raise BadRequest("query is required")
        limit = max(1, min(int(limit), 30))
        if accounts:
            selected = self.store.resolve(accounts)
        else:
            selected = [
                a for a in self.store.resolve(None) if CONTACTS_READONLY_SCOPE in (a.scopes or [])
            ]
        out: dict = {"accounts": {}, "errors": []}

        async def one(acc: Account):
            if CONTACTS_READONLY_SCOPE not in (acc.scopes or []):
                raise ContactsNotEnabled(
                    f"{acc.alias} was connected without contacts access; run "
                    f"multigmail auth add --alias {acc.alias} --email {acc.email} --reauth "
                    "--contacts (with the same other flags it was connected with)"
                )
            return acc.alias, await self.people(acc.alias).search(query, limit)

        gathered = await asyncio.gather(*(one(acc) for acc in selected), return_exceptions=True)
        for acc, outcome in zip(selected, gathered, strict=True):
            if isinstance(outcome, Exception):
                out["errors"].append(self._err(acc.alias, outcome))
                continue
            _, people = outcome
            out["accounts"][acc.alias] = people
        if not selected:
            out["note"] = (
                "no connected account has contacts access yet; re-consent one with "
                "multigmail auth add --contacts"
            )
        if not out["errors"]:
            del out["errors"]
        return out

    # -- fleet-wide metadata -------------------------------------------------
    async def status(self, accounts: list[str] | None = None, probe: bool = True) -> dict:
        selected = self.store.resolve(accounts) if accounts else self.store.list()
        rows: list[dict] = []

        async def one(acc: Account) -> dict:
            row = acc.public()
            if not probe or acc.disabled:
                return row
            try:
                profile = await self.client(acc.alias).profile()
                row["ok"] = True
                row["email"] = profile.get("emailAddress", acc.email)
                row["messages_total"] = profile.get("messagesTotal")
                row["history_id"] = profile.get("historyId")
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
