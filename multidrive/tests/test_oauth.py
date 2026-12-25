"""Authorization mechanics: PKCE URL shape, loopback callback, grant errors."""

from __future__ import annotations

import json
import queue
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest

from multidrive import config, oauth
from multidrive.errors import AuthError, ConfigError, ReauthRequired
from multidrive.oauth import build_auth_url, load_client_secrets, refresh_access_token


def test_auth_url_requests_a_durable_refresh_token():
    url = build_auth_url("cid", "http://127.0.0.1:9/", list(config.SCOPES), "st", "chal", "a@b.c")
    params = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(url).query))
    assert params["access_type"] == "offline"
    assert set(params["prompt"].split()) == {"consent", "select_account"}
    assert params["code_challenge_method"] == "S256"
    assert params["login_hint"] == "a@b.c"
    assert params["scope"] == "https://www.googleapis.com/auth/drive.readonly"


def test_client_secrets_loading(tmp_path):
    path = tmp_path / "client.json"
    path.write_text(json.dumps({"installed": {"client_id": "cid", "client_secret": "sec"}}))
    assert load_client_secrets(path) == ("cid", "sec")
    web = tmp_path / "web.json"
    web.write_text(json.dumps({"web": {"client_id": "cid", "client_secret": "sec"}}))
    with pytest.raises(ConfigError, match="Desktop"):
        load_client_secrets(web)


def test_no_browser_flow_prints_the_url_and_waits_for_the_loopback(monkeypatch, capsys):
    """--no-browser: no browser is launched; the printed URL's redirect completes the flow."""
    monkeypatch.setattr(
        oauth, "open_authorization_url", lambda *a, **k: pytest.fail("browser launched")
    )
    exchanged = []

    def exchange(*args):
        exchanged.append(args)
        return oauth.TokenResponse("test-access", time.time() + 3600, "test-refresh")

    monkeypatch.setattr(oauth, "exchange_code_sync", exchange)
    printed = queue.Queue()
    real_print = print

    def spy(*args, **kwargs):
        for arg in args:
            if str(arg).startswith("https://accounts.google.com/"):
                printed.put(str(arg).strip())
        real_print(*args, **kwargs)

    monkeypatch.setattr("builtins.print", spy)
    with ThreadPoolExecutor() as pool:
        future = pool.submit(oauth.run_installed_app_flow, "cid", "sec", list(config.SCOPES),
                             open_browser=False, timeout=5, login_hint="me@example.com")
        params = urllib.parse.parse_qs(urllib.parse.urlsplit(printed.get(timeout=3)).query)
        redirect = params["redirect_uri"][0]
        with httpx.Client(trust_env=False) as client:
            assert client.get(redirect + "favicon.ico").status_code == 404
            assert client.get(redirect, params={"state": "bad", "code": "x"}).status_code == 400
            response = client.get(redirect, params={"state": params["state"][0], "code": "ok"})
        assert "Authorization received" in response.text
        assert future.result(timeout=3).refresh_token == "test-refresh"
    assert len(exchanged) == 1 and exchanged[0][2] == "ok"


def test_edge_launch_never_uses_default_browser(monkeypatch):
    monkeypatch.setattr(oauth.Path, "is_file", lambda path: str(path).endswith("msedge.exe"))
    launched = []
    monkeypatch.setattr(oauth.subprocess, "Popen", lambda argv, **kwargs: launched.append(argv))
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: pytest.fail("default browser used"))
    oauth.open_authorization_url("https://accounts.google.com/test", "edge")
    assert launched[0][0].endswith("msedge.exe")


async def test_refresh_keeps_the_existing_refresh_token_when_google_omits_it():
    def handler(_request):
        return httpx.Response(200, json={"access_token": "at", "expires_in": 3599})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        token = await refresh_access_token(client, "cid", "sec", "rt-keep", "work")
    assert token.refresh_token == "rt-keep"


async def test_dead_grant_maps_to_reauth_required():
    def handler(_request):
        return httpx.Response(400, json={"error": "invalid_grant", "error_description": "revoked"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(ReauthRequired, match="work"):
            await refresh_access_token(client, "cid", "sec", "rt", "work")


async def test_token_errors_never_echo_the_raw_payload():
    def handler(_request):
        return httpx.Response(500, json={"error": "backend", "refresh_token": "SECRET-RT"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(AuthError) as exc:
            await refresh_access_token(client, "cid", "sec", "rt", "work")
    assert "SECRET-RT" not in str(exc.value)
    assert not isinstance(exc.value, ReauthRequired)
