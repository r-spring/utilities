"""Shared HTTP layer: one connection pool, uniform retry/backoff."""

from __future__ import annotations

import asyncio
import random

import httpx

from .config import SETTINGS
from .errors import ApiError, RateLimited

RETRY_STATUS = {429, 500, 502, 503, 504}
# Gmail reports per-user quota exhaustion as 403 with one of these reasons, not 429.
RATE_LIMIT_REASONS = {"rateLimitExceeded", "userRateLimitExceeded"}


def _is_rate_limited(status: int, payload: dict) -> bool:
    if status == 429:
        return True
    if status != 403:
        return False
    err = payload.get("error")
    if not isinstance(err, dict):
        return False
    reasons = {e.get("reason") for e in err.get("errors", []) or [] if isinstance(e, dict)}
    return bool(reasons & RATE_LIMIT_REASONS)


def _retry_after(resp: httpx.Response) -> float | None:
    raw = resp.headers.get("retry-after")
    if not raw:
        return None
    try:
        return float(raw)
    except ValueError:
        return None


class HttpClient:
    """Thin wrapper over httpx.AsyncClient with Google-shaped retry semantics."""

    def __init__(self, client: httpx.AsyncClient | None = None, max_retries: int | None = None):
        self._client = client or httpx.AsyncClient(
            timeout=SETTINGS.request_timeout,
            limits=httpx.Limits(max_connections=SETTINGS.global_concurrency + 8),
        )
        self._owned = client is None
        self.max_retries = SETTINGS.max_retries if max_retries is None else max_retries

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

    async def request_json(self, method: str, url: str, **kwargs) -> dict:
        """Issue a request, retrying transient failures with jittered backoff."""
        attempt = 0
        while True:
            try:
                resp = await self._client.request(method, url, **kwargs)
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                if attempt >= self.max_retries:
                    raise ApiError(f"network failure after {attempt + 1} attempts: {exc}") from exc
                await self._sleep(attempt, None)
                attempt += 1
                continue

            if resp.status_code < 400:
                if not resp.content:
                    return {}
                return resp.json()

            payload = _json_or_text(resp)
            limited = _is_rate_limited(resp.status_code, payload)
            if (resp.status_code in RETRY_STATUS or limited) and attempt < self.max_retries:
                await self._sleep(attempt, _retry_after(resp))
                attempt += 1
                continue

            message = _message_of(payload) or f"HTTP {resp.status_code}"
            if limited:
                raise RateLimited(message, resp.status_code, payload)
            raise ApiError(message, resp.status_code, payload)

    async def _sleep(self, attempt: int, retry_after: float | None) -> None:
        delay = retry_after if retry_after is not None else min(2**attempt, 16)
        await asyncio.sleep(delay + random.uniform(0, 0.5))


def _json_or_text(resp: httpx.Response) -> dict:
    try:
        return resp.json()
    except Exception:
        return {"error": {"message": resp.text[:500]}}


def _message_of(payload: dict) -> str | None:
    err = payload.get("error")
    if isinstance(err, dict):
        return err.get("message")
    if isinstance(err, str):
        return payload.get("error_description") or err
    return None
