"""Shared HTTP layer: one connection pool, GET by default, Drive-shaped retry/backoff.

Reads are GET only, enforced twice below the Drive client:

* `HttpClient.get_json` / `HttpClient.stream` refuse any method but GET before a
  request is built.
* A request event hook installed on the underlying httpx client refuses every non
  GET request that is not on the short allow-list below, so even code that reached
  for `HttpClient.raw` directly could not send anything else.

Writes exist for the opt in write tier and are an allow-list, not a method check.
`WRITE_RULES` names the only three requests that may ever be sent besides GET and the
OAuth token/revoke POSTs: create a file, replace a file's content, and replace text
in a Google Doc. Each rule fixes the method, the exact URL shape, the query parameters
that may appear and the shape of the body. Anything else (delete, trash, share, copy,
move, rename, metadata changes, any other endpoint) is refused before a byte leaves
the process. `HttpClient.write_json` is the only entry point and checks the same list.

Retries: 429, 5xx, network errors and the 403s Drive uses for throttling
(`rateLimitExceeded`, `userRateLimitExceeded`) back off exponentially with jitter,
honoring Retry-After, within `Settings.retry_budget` seconds of total sleep. Real
permission 403s (`insufficientPermissions`, `forbidden`, `accessNotConfigured`, ...)
never retry. A write retries only when Google clearly did not act (429 and throttling
403s); a network failure or 5xx during a write raises `WriteUncertain` instead.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import random
import re
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass

import httpx

from . import config
from .config import SETTINGS
from .errors import (
    ApiError,
    DocsApiDisabled,
    DriveApiDisabled,
    ExportTooLarge,
    ForbiddenOperation,
    NotFound,
    PermissionDenied,
    RateLimited,
    WriteUncertain,
)

RETRY_STATUS = {429, 500, 502, 503, 504}
RATE_LIMIT_REASONS = {"rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"}
DISABLED_REASONS = {"accessNotConfigured", "SERVICE_DISABLED"}
EXPORT_LIMIT_REASONS = {"exportSizeLimitExceeded"}
# OAuth token mint and revoke: the only POSTs the read tier ever makes.
_OAUTH_WRITE_URLS = frozenset({config.TOKEN_URI, config.REVOKE_URI})

# Drive and Docs ids. Anything else in that URL segment (a slash, a dot, a percent
# escape) fails the match, so a crafted id cannot reach another endpoint.
_ID = r"[A-Za-z0-9_-]+"
# The only metadata a created file may carry.
CREATE_METADATA_KEYS = frozenset({"name", "parents", "mimeType"})
# The only Docs edit that may be sent.
DOC_REQUEST_KINDS = frozenset({"replaceAllText"})


@dataclass(frozen=True)
class WriteRule:
    """One allowed write: method, exact URL shape and the query parameters it may carry."""

    name: str
    method: str
    url: re.Pattern[str]
    # query parameter -> the one value it may have (None: any value). No others pass.
    params: Mapping[str, str | None]
    required: frozenset[str] = frozenset()


WRITE_RULES: tuple[WriteRule, ...] = (
    WriteRule(
        "create",
        "POST",
        re.compile(re.escape(config.UPLOAD_API) + r"/files"),
        {"uploadType": "multipart", "supportsAllDrives": "true", "fields": None},
        frozenset({"uploadType"}),
    ),
    WriteRule(
        "replace",
        "PATCH",
        re.compile(re.escape(config.UPLOAD_API) + rf"/files/{_ID}"),
        {"uploadType": "media", "supportsAllDrives": "true", "fields": None},
        frozenset({"uploadType"}),
    ),
    WriteRule(
        "doc_update",
        "POST",
        re.compile(re.escape(config.DOCS_API) + rf"/documents/{_ID}:batchUpdate"),
        {"fields": None},
    ),
)


def match_write_rule(method: str, url: httpx.URL | str) -> WriteRule | None:
    """The rule this request satisfies, or None. Method, URL and every query parameter count."""
    parsed = httpx.URL(str(url))
    bare = str(parsed.copy_with(query=None, fragment=None))
    items = parsed.params.multi_items()
    names = [key for key, _ in items]
    for rule in WRITE_RULES:
        if method.upper() != rule.method or not rule.url.fullmatch(bare):
            continue
        if len(names) != len(set(names)) or not rule.required <= set(names):
            return None
        for key, value in items:
            if key not in rule.params:
                return None
            wanted = rule.params[key]
            if wanted is not None and value != wanted:
                return None
        return rule
    return None


def require_write_rule(method: str, url: httpx.URL | str) -> WriteRule:
    rule = match_write_rule(method, url)
    if rule is None:
        parsed = httpx.URL(str(url))
        raise ForbiddenOperation(
            f"multidrive refused {method.upper()} {parsed.host}{parsed.path}: "
            "it is not one of the allowed writes"
        )
    return rule


def _only_get(method: str) -> None:
    if method.upper() != "GET":
        raise ForbiddenOperation(
            f"multidrive reads are GET only: HTTP {method.upper()} is never sent here"
        )


def _multipart_metadata(body: bytes, content_type: str) -> dict | None:
    """The JSON metadata part of a multipart/related upload, or None if it is not one."""
    match = re.match(r'multipart/related;\s*boundary="?([A-Za-z0-9\'()+_,./:=?-]+)"?\s*$',
                     content_type)
    if not match:
        return None
    parts = body.split(b"--" + match.group(1).encode())
    if len(parts) != 4 or parts[0] != b"" or not parts[3].startswith(b"--"):
        return None
    head, sep, payload = parts[1].partition(b"\r\n\r\n")
    if not sep or b"application/json" not in head.lower():
        return None
    try:
        meta = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    return meta if isinstance(meta, dict) else None


def _check_write_body(rule: WriteRule, request: httpx.Request) -> None:
    """Refuse a write whose body could do more than its rule allows."""
    try:
        body = request.content
    except httpx.RequestNotRead:
        raise ForbiddenOperation("multidrive refused a streamed write body") from None
    content_type = request.headers.get("content-type", "")
    if rule.name == "replace":
        # uploadType=media: the body is the file itself, so no metadata can ride along.
        if content_type.lower().startswith("multipart/"):
            raise ForbiddenOperation("multidrive refused a multipart body on a content replace")
        return
    if rule.name == "create":
        meta = _multipart_metadata(body, content_type)
        parents = (meta or {}).get("parents")
        ok = (
            meta is not None
            and set(meta) <= CREATE_METADATA_KEYS
            and isinstance(meta.get("name"), str)
            and bool(meta["name"])
            and isinstance(parents, list)
            and len(parents) == 1
            and isinstance(parents[0], str)
            and isinstance(meta.get("mimeType", ""), str)
        )
        if not ok:
            raise ForbiddenOperation(
                "multidrive refused a file create whose metadata is not exactly "
                "name, one parent folder and an optional type"
            )
        return
    try:
        doc = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        doc = None
    requests = doc.get("requests") if isinstance(doc, dict) else None
    control = doc.get("writeControl", {}) if isinstance(doc, dict) else None
    ok = (
        isinstance(doc, dict)
        and set(doc) <= {"requests", "writeControl"}
        and isinstance(requests, list)
        and bool(requests)
        and all(isinstance(r, dict) and set(r) <= DOC_REQUEST_KINDS and r for r in requests)
        and isinstance(control, dict)
        and set(control) <= {"requiredRevisionId"}
    )
    if not ok:
        raise ForbiddenOperation(
            "multidrive refused a Google Docs edit that is not a plain text replacement"
        )


async def _transport_guard(request: httpx.Request) -> None:
    """Last line of defense, run by httpx before any byte leaves the process."""
    if request.method == "GET":
        return
    bare = str(request.url.copy_with(query=None, fragment=None))
    if request.method == "POST" and bare in _OAUTH_WRITE_URLS:
        return
    rule = match_write_rule(request.method, request.url)
    if rule is None:
        raise ForbiddenOperation(
            f"multidrive refused {request.method} {request.url.host}{request.url.path}: "
            "it is not one of the allowed writes"
        )
    _check_write_body(rule, request)


def install_guard(client: httpx.AsyncClient) -> httpx.AsyncClient:
    hooks = client.event_hooks
    if _transport_guard not in hooks.get("request", []):
        hooks.setdefault("request", []).append(_transport_guard)
        client.event_hooks = hooks
    return client


def _retry_after(resp: httpx.Response) -> float | None:
    raw = resp.headers.get("retry-after")
    if not raw:
        return None
    try:
        return max(0.0, float(raw))
    except ValueError:
        return None


def error_reasons(payload: dict) -> set[str]:
    """Collect Google error reasons from both the legacy and the google.rpc shapes."""
    err = payload.get("error")
    out: set[str] = set()
    if not isinstance(err, dict):
        return out
    for item in err.get("errors") or []:
        if isinstance(item, dict) and item.get("reason"):
            out.add(str(item["reason"]))
    for item in err.get("details") or []:
        if isinstance(item, dict) and item.get("reason"):
            out.add(str(item["reason"]))
    return out


def _project_of(payload: dict, message: str) -> str | None:
    err = payload.get("error")
    if isinstance(err, dict):
        for item in err.get("details") or []:
            meta = item.get("metadata") if isinstance(item, dict) else None
            consumer = (meta or {}).get("consumer", "")
            match = re.search(r"projects/(\d+)", consumer)
            if match:
                return match.group(1)
    match = re.search(r"project[s]?[ /:]+(\d{6,})", message)
    return match.group(1) if match else None


def classify(status: int, payload: dict, service: str = "drive") -> ApiError:
    reasons = error_reasons(payload)
    message = _message_of(payload) or f"HTTP {status}"
    if reasons & DISABLED_REASONS:
        project = _project_of(payload, message)
        where = f" (project number {project})" if project else ""
        api = "docs" if service == "docs" else "drive"
        link = (
            f"https://console.cloud.google.com/apis/library/{api}.googleapis.com"
            + (f"?project={project}" if project else "")
        )
        if service == "docs":
            return DocsApiDisabled(
                "The Google Docs API is not enabled in the Google Cloud project that owns "
                f"the OAuth client{where}. Enable it at {link}, wait a few minutes, then "
                "retry. Google Docs edits need it; Drive reads and file uploads do not.",
                status,
                payload,
            )
        return DriveApiDisabled(
            "The Google Drive API is not enabled in the Google Cloud project that owns "
            f"the OAuth client{where}. Enable it at {link}, wait a few minutes, then retry. "
            "The project number is the numeric prefix of the OAuth client id.",
            status,
            payload,
        )
    if reasons & EXPORT_LIMIT_REASONS:
        return ExportTooLarge(
            f"{message} (Google caps exports of native files; open it in Drive instead)",
            status,
            payload,
        )
    if status == 429 or reasons & RATE_LIMIT_REASONS:
        return RateLimited(message, status, payload)
    if status == 403:
        return PermissionDenied(message, status, payload)
    if status == 404:
        return NotFound(message, status, payload)
    return ApiError(message, status, payload)


def is_retryable(status: int, payload: dict) -> bool:
    if status in RETRY_STATUS:
        return True
    return status == 403 and bool(error_reasons(payload) & RATE_LIMIT_REASONS)


def _is_throttle(status: int, payload: dict) -> bool:
    """Responses that prove Google did not act, so a write may be sent again."""
    return status == 429 or (status == 403 and bool(error_reasons(payload) & RATE_LIMIT_REASONS))


def _service_of(url: str) -> str:
    return "docs" if httpx.URL(url).host == config.DOCS_HOST else "drive"


class HttpClient:
    """Thin wrapper over httpx.AsyncClient: GET by default, with Google-shaped retries."""

    def __init__(
        self,
        client: httpx.AsyncClient | None = None,
        max_retries: int | None = None,
        retry_budget: float | None = None,
    ):
        self._client = install_guard(
            client
            or httpx.AsyncClient(
                timeout=SETTINGS.request_timeout,
                limits=httpx.Limits(max_connections=SETTINGS.global_concurrency + 8),
                follow_redirects=True,
            )
        )
        self._owned = client is None
        self.max_retries = SETTINGS.max_retries if max_retries is None else max_retries
        self.retry_budget = SETTINGS.retry_budget if retry_budget is None else retry_budget

    @property
    def raw(self) -> httpx.AsyncClient:
        return self._client

    async def aclose(self) -> None:
        if self._owned:
            await self._client.aclose()

    async def __aenter__(self) -> HttpClient:
        return self

    async def __aexit__(self, *_exc) -> None:
        await self.aclose()

    async def get_json(self, url: str, **kwargs) -> dict:
        resp = await self._send("GET", url, stream=False, **kwargs)
        if not resp.content:
            return {}
        return resp.json()

    async def request_json(self, method: str, url: str, **kwargs) -> dict:
        """Kept for API symmetry with multigmail; anything but GET raises."""
        _only_get(method)
        return await self.get_json(url, **kwargs)

    async def write_json(self, method: str, url: str, **kwargs) -> dict:
        """Send one allow-listed write (see WRITE_RULES). The only non GET entry point."""
        resp = await self._send(method, url, stream=False, write=True, **kwargs)
        if not resp.content:
            return {}
        return resp.json()

    async def open(self, method: str, url: str, **kwargs) -> httpx.Response:
        """Open a streamed GET after retries. The caller must `aclose()` the response."""
        _only_get(method)
        return await self._send("GET", url, stream=True, **kwargs)

    @contextlib.asynccontextmanager
    async def stream(self, method: str, url: str, **kwargs) -> AsyncIterator[httpx.Response]:
        """Streamed GET (downloads/exports) as a context manager."""
        resp = await self.open(method, url, **kwargs)
        try:
            yield resp
        finally:
            await resp.aclose()

    async def _send(
        self, method: str, url: str, *, stream: bool, write: bool = False, **kwargs
    ) -> httpx.Response:
        if write:
            require_write_rule(method, httpx.URL(url, params=kwargs.get("params")))
        else:
            _only_get(method)
        service = _service_of(url)
        attempt = 0
        slept = 0.0
        while True:
            try:
                request = self._client.build_request(method, url, **kwargs)
                resp = await self._client.send(request, stream=stream)
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                if write:
                    raise WriteUncertain(
                        f"network failure during a write ({exc}). It may or may not have "
                        "been applied: look at the file before trying again."
                    ) from exc
                delay = self._delay(attempt, None)
                if attempt >= self.max_retries or slept + delay > self.retry_budget:
                    raise ApiError(f"network failure after {attempt + 1} attempts: {exc}") from exc
                await asyncio.sleep(delay)
                slept += delay
                attempt += 1
                continue

            if resp.status_code < 400:
                return resp

            if stream:
                await resp.aread()
                await resp.aclose()
            payload = _json_or_text(resp)
            if write and resp.status_code >= 500:
                raise WriteUncertain(
                    f"Google answered HTTP {resp.status_code} to a write. It may or may not "
                    "have been applied: look at the file before trying again.",
                    resp.status_code,
                    payload,
                )
            retryable = (
                _is_throttle(resp.status_code, payload)
                if write
                else is_retryable(resp.status_code, payload)
            )
            if retryable and attempt < self.max_retries:
                delay = self._delay(attempt, _retry_after(resp))
                if slept + delay <= self.retry_budget:
                    await asyncio.sleep(delay)
                    slept += delay
                    attempt += 1
                    continue
            raise classify(resp.status_code, payload, service)

    @staticmethod
    def _delay(attempt: int, retry_after: float | None) -> float:
        if retry_after is not None:
            return retry_after + random.uniform(0, 0.5)
        base = min(2.0**attempt, SETTINGS.backoff_cap)
        return base + random.uniform(0, base / 2)


def _json_or_text(resp: httpx.Response) -> dict:
    try:
        data = resp.json()
        return data if isinstance(data, dict) else {"error": {"message": str(data)[:300]}}
    except Exception:
        return {"error": {"message": resp.text[:300]}}


def _message_of(payload: dict) -> str | None:
    err = payload.get("error")
    if isinstance(err, dict):
        return err.get("message")
    if isinstance(err, str):
        return payload.get("error_description") or err
    return None
