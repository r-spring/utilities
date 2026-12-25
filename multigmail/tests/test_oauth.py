"""Authorization mechanics: PKCE URL shape, grant errors, delegated JWTs."""

from __future__ import annotations

import base64
import json
import queue
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from multigmail import config, oauth
from multigmail.errors import AuthError, ConfigError, ReauthRequired
from multigmail.oauth import (
    build_auth_url,
    delegated_access_token,
    load_client_secrets,
    load_service_account,
    refresh_access_token,
    sign_assertion,
)


def test_auth_url_requests_a_durable_refresh_token():
    url = build_auth_url(
        "cid", "http://127.0.0.1:9/", list(config.READONLY_SCOPES), "st", "chal", "a@b.com"
    )
    params = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(url).query))
    # These two are the difference between authorizing once and authorizing forever.
    assert params["access_type"] == "offline"
    # consent keeps the refresh token durable; select_account stops the browser's
    # current session being handed back as if it were a new mailbox.
    assert params["prompt"] == "select_account consent"
    assert params["include_granted_scopes"] == "false"
    assert params["code_challenge_method"] == "S256"
    assert params["code_challenge"] == "chal"
    assert params["state"] == "st"
    assert params["login_hint"] == "a@b.com"
    assert "gmail.readonly" in params["scope"]


def test_client_secrets_loading(tmp_path):
    path = tmp_path / "client.json"
    path.write_text(json.dumps({"installed": {"client_id": "cid", "client_secret": "sec"}}))
    assert load_client_secrets(path) == ("cid", "sec")

    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"nope": {}}))
    with pytest.raises(ConfigError, match="not an OAuth client file"):
        load_client_secrets(bad)

    partial = tmp_path / "partial.json"
    partial.write_text(json.dumps({"installed": {"client_id": "cid"}}))
    with pytest.raises(ConfigError, match="client_secret"):
        load_client_secrets(partial)


def test_web_client_is_rejected_before_starting_loopback(tmp_path):
    path = tmp_path / "web.json"
    path.write_text(json.dumps({"web": {"client_id": "cid", "client_secret": "sec"}}))
    with pytest.raises(ConfigError, match="Desktop"):
        load_client_secrets(path)


def test_callback_ignores_stray_requests_and_validates_state(monkeypatch):
    urls = queue.Queue()
    monkeypatch.setattr(oauth, "open_authorization_url", lambda url, browser: urls.put(url))
    exchanged = []
    def exchange(*args):
        exchanged.append(args)
        return oauth.TokenResponse("test-access", time.time() + 3600, "test-refresh")
    monkeypatch.setattr(oauth, "exchange_code_sync", exchange)
    with ThreadPoolExecutor() as pool:
        future = pool.submit(oauth.run_installed_app_flow, "cid", "sec", ["readonly"],
                             timeout=5, login_hint="personal@gmail.com")
        params = urllib.parse.parse_qs(urllib.parse.urlsplit(urls.get(timeout=3)).query)
        redirect = params["redirect_uri"][0]
        with httpx.Client(trust_env=False) as client:
            assert client.get(redirect + "favicon.ico").status_code == 404
            assert client.get(redirect, params={"state": "bad", "code": "wrong"}).status_code == 400
            assert not exchanged
            response = client.get(redirect, params={"state": params["state"][0], "code": "right"})
        assert "Authorization received" in response.text
        assert "Account connected" not in response.text
        assert future.result(timeout=3).refresh_token == "test-refresh"
    assert len(exchanged) == 1 and exchanged[0][2] == "right"


def test_edge_launch_never_uses_default_browser(monkeypatch):
    monkeypatch.setattr(oauth.Path, "is_file", lambda path: str(path).endswith("msedge.exe"))
    launched = []
    monkeypatch.setattr(oauth.subprocess, "Popen", lambda argv, **kwargs: launched.append(argv))
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: pytest.fail("default browser used"))
    oauth.open_authorization_url("https://accounts.google.com/test", "edge")
    assert launched[0][0].endswith("msedge.exe")
    assert launched[0][1] == "https://accounts.google.com/test"


def test_missing_edge_reports_without_falling_back(monkeypatch):
    monkeypatch.setattr(oauth.Path, "is_file", lambda path: False)
    monkeypatch.setattr(oauth.shutil, "which", lambda name: None)
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: pytest.fail("default browser used"))
    with pytest.raises(AuthError, match="Edge"):
        oauth.open_authorization_url("https://accounts.google.com/test", "edge")


async def test_refresh_keeps_the_existing_refresh_token_when_google_omits_it():
    def handler(_request):
        return httpx.Response(200, json={"access_token": "at", "expires_in": 3599})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        token = await refresh_access_token(client, "cid", "sec", "rt-keep", "work")
    assert token.access_token == "at"
    assert token.refresh_token == "rt-keep"
    assert token.expires_at > time.time() + 3000


async def test_dead_grant_maps_to_reauth_required():
    def handler(_request):
        return httpx.Response(400, json={"error": "invalid_grant", "error_description": "revoked"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(ReauthRequired, match="work"):
            await refresh_access_token(client, "cid", "sec", "rt", "work")


async def test_transient_token_failure_is_not_a_reauth():
    def handler(_request):
        return httpx.Response(500, json={"error": "backend_error"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(AuthError) as exc:
            await refresh_access_token(client, "cid", "sec", "rt", "work")
    assert not isinstance(exc.value, ReauthRequired)


def _service_account(tmp_path):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    info = {
        "type": "service_account",
        "client_email": "svc@project.iam.gserviceaccount.com",
        "client_id": "12345",
        "private_key_id": "kid1",
        "private_key": pem,
        "token_uri": config.TOKEN_URI,
    }
    path = tmp_path / "sa.json"
    path.write_text(json.dumps(info))
    return info, path, key.public_key()


def _b64url_decode(segment: str) -> bytes:
    return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))


def test_delegated_assertion_is_a_valid_rs256_jwt(tmp_path):
    info, path, public_key = _service_account(tmp_path)
    assert load_service_account(path)["client_email"] == info["client_email"]

    assertion = sign_assertion(info, ["scope-a"], "user@corp.com")
    header_b64, claims_b64, sig_b64 = assertion.split(".")
    header = json.loads(_b64url_decode(header_b64))
    claims = json.loads(_b64url_decode(claims_b64))

    assert header == {"alg": "RS256", "typ": "JWT", "kid": "kid1"}
    assert claims["iss"] == info["client_email"]
    assert claims["sub"] == "user@corp.com", "sub is the impersonated mailbox"
    assert claims["aud"] == config.TOKEN_URI
    assert claims["scope"] == "scope-a"
    assert claims["exp"] > claims["iat"]

    public_key.verify(
        _b64url_decode(sig_b64),
        f"{header_b64}.{claims_b64}".encode(),
        padding.PKCS1v15(),
        hashes.SHA256(),
    )


def test_service_account_file_validation(tmp_path):
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"client_email": "x"}))
    with pytest.raises(ConfigError, match="private_key"):
        load_service_account(bad)


async def test_delegated_token_exchange(tmp_path):
    info, _, _ = _service_account(tmp_path)
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(dict(httpx.QueryParams(request.content.decode())))
        return httpx.Response(200, json={"access_token": "at-deleg", "expires_in": 3600})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        token = await delegated_access_token(client, info, ["scope-a"], "user@corp.com")

    assert token.access_token == "at-deleg"
    assert seen["grant_type"] == "urn:ietf:params:oauth:grant-type:jwt-bearer"
    assert seen["assertion"].count(".") == 2


async def test_missing_domain_delegation_explains_the_admin_step(tmp_path):
    info, _, _ = _service_account(tmp_path)

    def handler(_request):
        return httpx.Response(
            401, json={"error": "unauthorized_client", "error_description": "not authorized"}
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(AuthError, match="admin console"):
            await delegated_access_token(client, info, ["scope-a"], "user@corp.com")
