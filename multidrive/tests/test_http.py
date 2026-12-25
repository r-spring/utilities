import httpx
import pytest

from conftest import no_sleep
from multidrive.errors import (
    ApiError,
    DriveApiDisabled,
    ExportTooLarge,
    NotFound,
    PermissionDenied,
    RateLimited,
)
from multidrive.http import HttpClient

URL = "https://www.googleapis.com/drive/v3/files"


def _client(handler, **kwargs) -> HttpClient:
    return HttpClient(httpx.AsyncClient(transport=httpx.MockTransport(handler)), **kwargs)


def _err(status, reason, message="denied", headers=None):
    body = {"error": {"code": status, "message": message,
                      "errors": [{"reason": reason, "message": message}]}}
    return httpx.Response(status, json=body, headers=headers or {})


async def test_retries_transient_status_then_succeeds(monkeypatch):
    slept = no_sleep(monkeypatch)
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        if calls["n"] < 3:
            return httpx.Response(503, json={"error": {"message": "backend"}})
        return httpx.Response(200, json={"ok": True})

    assert await _client(handler, max_retries=3).get_json(URL) == {"ok": True}
    assert calls["n"] == 3
    assert len(slept) == 2 and slept[0] < slept[1], "backoff must grow"


@pytest.mark.parametrize("reason", ["rateLimitExceeded", "userRateLimitExceeded"])
async def test_rate_limit_403_is_retried_then_succeeds(monkeypatch, reason):
    slept = no_sleep(monkeypatch)
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        if calls["n"] < 3:
            return _err(403, reason, "Rate limit exceeded")
        return httpx.Response(200, json={"files": []})

    assert await _client(handler, max_retries=4).get_json(URL) == {"files": []}
    assert calls["n"] == 3 and len(slept) == 2


async def test_rpc_style_rate_limit_reason_is_retried(monkeypatch):
    no_sleep(monkeypatch)
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(403, json={"error": {
                "code": 403, "message": "Quota exceeded", "status": "PERMISSION_DENIED",
                "details": [{"@type": "type.googleapis.com/google.rpc.ErrorInfo",
                             "reason": "RATE_LIMIT_EXCEEDED"}]}})
        return httpx.Response(200, json={"ok": 1})

    assert await _client(handler).get_json(URL) == {"ok": 1}


async def test_honors_retry_after_header(monkeypatch):
    slept = no_sleep(monkeypatch)
    state = {"n": 0}

    def handler(_request):
        state["n"] += 1
        if state["n"] == 1:
            return httpx.Response(429, headers={"Retry-After": "7"}, json={})
        return httpx.Response(200, json={"ok": 1})

    await _client(handler, max_retries=2).get_json(URL)
    assert 7 <= slept[0] < 8


async def test_retry_budget_bounds_total_sleep(monkeypatch):
    slept = no_sleep(monkeypatch)
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        return _err(403, "userRateLimitExceeded", "slow down")

    client = _client(handler, max_retries=50, retry_budget=10.0)
    with pytest.raises(RateLimited) as exc:
        await client.get_json(URL)
    assert exc.value.status == 403 and "slow down" in str(exc.value)
    assert sum(slept) <= 10.0
    assert calls["n"] == len(slept) + 1


async def test_retry_after_beyond_budget_gives_up_immediately(monkeypatch):
    slept = no_sleep(monkeypatch)

    def handler(_request):
        return httpx.Response(429, headers={"Retry-After": "600"}, json={})

    with pytest.raises(RateLimited):
        await _client(handler, max_retries=5, retry_budget=30.0).get_json(URL)
    assert slept == []


async def test_gives_up_after_max_retries_and_reports_rate_limited(monkeypatch):
    no_sleep(monkeypatch)
    handler = lambda _r: httpx.Response(429, json={"error": {"message": "quota"}})  # noqa: E731
    with pytest.raises(RateLimited) as exc:
        await _client(handler, max_retries=1).get_json(URL)
    assert exc.value.status == 429 and exc.value.code == "rate_limited"


@pytest.mark.parametrize("reason", ["insufficientPermissions", "forbidden", "domainPolicy"])
async def test_real_permission_403_is_not_retried(monkeypatch, reason):
    slept = no_sleep(monkeypatch)
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        return _err(403, reason, "The user does not have sufficient permissions")

    with pytest.raises(PermissionDenied) as exc:
        await _client(handler, max_retries=5).get_json(URL)
    assert calls["n"] == 1 and slept == []
    assert exc.value.code == "forbidden"


async def test_access_not_configured_names_the_project_and_the_fix(monkeypatch):
    slept = no_sleep(monkeypatch)
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        return _err(403, "accessNotConfigured",
                    "Google Drive API has not been used in project 987654321098 before or "
                    "it is disabled.")

    with pytest.raises(DriveApiDisabled) as exc:
        await _client(handler, max_retries=5).get_json(URL)
    assert calls["n"] == 1 and slept == []
    message = str(exc.value)
    assert exc.value.code == "drive_api_disabled"
    assert "987654321098" in message and "Enable" in message
    assert "drive.googleapis.com" in message


async def test_service_disabled_rpc_shape_reads_project_from_metadata():
    def handler(_request):
        return httpx.Response(403, json={"error": {
            "code": 403, "message": "API disabled", "status": "PERMISSION_DENIED",
            "details": [{"reason": "SERVICE_DISABLED",
                         "metadata": {"consumer": "projects/555555555555"}}]}})

    with pytest.raises(DriveApiDisabled, match="555555555555"):
        await _client(handler).get_json(URL)


async def test_export_size_limit_is_a_distinct_non_retried_error(monkeypatch):
    slept = no_sleep(monkeypatch)
    handler = lambda _r: _err(403, "exportSizeLimitExceeded", "too large")  # noqa: E731
    with pytest.raises(ExportTooLarge):
        await _client(handler, max_retries=3).get_json(URL)
    assert slept == []


async def test_not_found_maps_to_its_own_code():
    handler = lambda _r: _err(404, "notFound", "File not found: x.")  # noqa: E731
    with pytest.raises(NotFound) as exc:
        await _client(handler).get_json(URL)
    assert exc.value.as_dict()["code"] == "not_found"


async def test_network_errors_retry_then_surface(monkeypatch):
    no_sleep(monkeypatch)

    def handler(_request):
        raise httpx.ConnectError("boom")

    with pytest.raises(ApiError, match="network failure after 3 attempts"):
        await _client(handler, max_retries=2).get_json(URL)


async def test_non_json_error_body_still_reports():
    handler = lambda _r: httpx.Response(400, text="<html>bad request</html>")  # noqa: E731
    with pytest.raises(ApiError, match="bad request"):
        await _client(handler, max_retries=0).get_json(URL)


async def test_streamed_download_retries_before_returning_body(monkeypatch):
    no_sleep(monkeypatch)
    calls = {"n": 0}

    def handler(_request):
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(503, json={"error": {"message": "later"}})
        return httpx.Response(200, content=b"abc" * 1000)

    client = _client(handler, max_retries=2)
    async with client.stream("GET", URL) as resp:
        body = b"".join([chunk async for chunk in resp.aiter_bytes()])
    assert body == b"abc" * 1000 and calls["n"] == 2
