import httpx
import pytest

from multigmail.errors import ApiError, RateLimited
from multigmail.http import HttpClient


async def test_retries_transient_status_then_succeeds(monkeypatch):
    slept: list[float] = []

    async def no_sleep(delay):
        slept.append(delay)

    monkeypatch.setattr("multigmail.http.asyncio.sleep", no_sleep)
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        if calls["n"] < 3:
            return httpx.Response(503, json={"error": {"message": "backend"}})
        return httpx.Response(200, json={"ok": True})

    client = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=3)
    assert await client.request_json("GET", "https://example.com") == {"ok": True}
    assert calls["n"] == 3
    assert len(slept) == 2 and slept[0] < slept[1], "backoff must grow"


async def test_honors_retry_after_header(monkeypatch):
    slept: list[float] = []

    async def record(delay):
        slept.append(delay)

    monkeypatch.setattr("multigmail.http.asyncio.sleep", record)
    state = {"n": 0}

    def handler(_request):
        state["n"] += 1
        if state["n"] == 1:
            return httpx.Response(429, headers={"Retry-After": "7"}, json={})
        return httpx.Response(200, json={"ok": 1})

    client = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=2)
    await client.request_json("GET", "https://example.com")
    assert 7 <= slept[0] < 8


async def test_gives_up_and_reports_rate_limited(monkeypatch):
    async def no_sleep(_d):
        return None

    monkeypatch.setattr("multigmail.http.asyncio.sleep", no_sleep)
    handler = lambda _r: httpx.Response(429, json={"error": {"message": "quota"}})  # noqa: E731
    client = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=1)
    with pytest.raises(RateLimited) as exc:
        await client.request_json("GET", "https://example.com")
    assert exc.value.status == 429 and "quota" in str(exc.value)


async def test_client_errors_are_not_retried():
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        return httpx.Response(404, json={"error": {"message": "Not Found"}})

    client = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=3)
    with pytest.raises(ApiError) as exc:
        await client.request_json("GET", "https://example.com")
    assert calls["n"] == 1 and exc.value.status == 404


async def test_network_errors_retry_then_surface(monkeypatch):
    async def no_sleep(_d):
        return None

    monkeypatch.setattr("multigmail.http.asyncio.sleep", no_sleep)

    def handler(_request):
        raise httpx.ConnectError("boom")

    client = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=2)
    with pytest.raises(ApiError, match="network failure after 3 attempts"):
        await client.request_json("GET", "https://example.com")


async def test_non_json_error_body_still_reports(monkeypatch):
    handler = lambda _r: httpx.Response(400, text="<html>bad request</html>")  # noqa: E731
    client = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=0)
    with pytest.raises(ApiError, match="bad request"):
        await client.request_json("GET", "https://example.com")


async def test_gmail_403_rate_limit_is_retried(monkeypatch):
    """Gmail signals per-user quota as 403 userRateLimitExceeded, not 429."""

    async def no_sleep(_d):
        return None

    monkeypatch.setattr("multigmail.http.asyncio.sleep", no_sleep)
    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        if calls["n"] < 3:
            return httpx.Response(
                403,
                json={"error": {"code": 403, "errors": [{"reason": "userRateLimitExceeded"}]}},
            )
        return httpx.Response(200, json={"ok": True})

    client = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=3)
    assert await client.request_json("GET", "https://x") == {"ok": True}
    assert calls["n"] == 3


async def test_plain_403_is_not_retried():
    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        return httpx.Response(403, json={"error": {"code": 403, "message": "denied"}})

    client = HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), max_retries=3)
    with pytest.raises(ApiError) as info:
        await client.request_json("GET", "https://x")
    assert info.value.status == 403 and not isinstance(info.value, RateLimited)
    assert calls["n"] == 1
