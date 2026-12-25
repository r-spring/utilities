"""Token acquisition: installed-app OAuth with PKCE, then silent refresh.

One browser round trip per Google account, ever. Google returns a refresh token
(access_type=offline + prompt=consent) that we keep; every later access token is
minted from it silently.

The only non GET requests this package makes are the POSTs in this module, and
they go only to Google's token and revoke endpoints (see tests/test_read_only.py).
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import time
import urllib.parse
import webbrowser
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import httpx

from . import config
from .errors import AuthError, ConfigError, ReauthRequired

# Google returns these when the grant itself is dead; anything else is transient.
_DEAD_GRANT = {"invalid_grant", "invalid_rapt", "unauthorized_client"}


@dataclass
class TokenResponse:
    access_token: str
    expires_at: float
    refresh_token: str | None = None
    scope: str | None = None


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _now() -> float:
    return time.time()


def load_client_secrets(path: str | Path) -> tuple[str, str]:
    """Read a Google Cloud OAuth client JSON ("Desktop app" credential)."""
    data = json.loads(Path(path).expanduser().read_text())
    node = data.get("installed")
    if not node:
        raise ConfigError(
            f"{path} is not an OAuth client file for a Desktop app; "
            "download a Desktop OAuth client (installed), not a Web/IAP client"
        )
    try:
        return node["client_id"], node["client_secret"]
    except KeyError as exc:
        raise ConfigError(f"{path} is missing {exc.args[0]!r}") from exc


class _AuthServer(HTTPServer):
    expected_state: str
    result: dict | None = None


class _CallbackHandler(BaseHTTPRequestHandler):
    """Single-shot handler for the loopback redirect."""

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != "/":
            self.send_error(404)
            return
        params = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
        if params.get("state") != self.server.expected_state:
            self.send_error(400, "Invalid authorization state")
            return
        if not params.get("code") and not params.get("error"):
            self.send_error(400, "Missing authorization response")
            return
        self.server.result = params
        ok = "code" in params
        body = (
            "<html><body style='font-family:system-ui;padding:2rem'>"
            f"<h3>{'Authorization received.' if ok else 'Authorization failed.'}</h3>"
            "<p>Return to the terminal for the verified account result.</p></body></html>"
        ).encode()
        self.send_response(200 if ok else 400)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):  # silence stdlib request logging
        return


def build_auth_url(
    client_id: str,
    redirect_uri: str,
    scopes: list[str],
    state: str,
    code_challenge: str,
    login_hint: str | None = None,
) -> str:
    params = {
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(scopes),
        "state": state,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
        # The pair that produces a durable refresh token.
        "access_type": "offline",
        "prompt": "consent select_account",
        # Never merge in scopes granted to this client earlier (for example the
        # multigmail Gmail grant): the new token must hold drive.readonly only.
        "include_granted_scopes": "false",
    }
    if login_hint:
        params["login_hint"] = login_hint
    return f"{config.AUTH_URI}?{urllib.parse.urlencode(params)}"


def open_authorization_url(url: str, browser: str = "edge") -> None:
    """Honor Edge explicitly; never silently fall back to another browser."""
    if browser == "default":
        if not webbrowser.open(url):
            raise AuthError("Default browser did not open; use the printed URL")
        return
    candidates = [
        Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)"))
        / "Microsoft/Edge/Application/msedge.exe",
        Path(os.environ.get("PROGRAMFILES", r"C:\Program Files"))
        / "Microsoft/Edge/Application/msedge.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft/Edge/Application/msedge.exe",
        Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
    ]
    executable = next((str(p) for p in candidates if p.is_file()), None)
    executable = executable or shutil.which("microsoft-edge") or shutil.which("msedge")
    if not executable:
        raise AuthError("Microsoft Edge was not found; open the printed URL in Edge")
    subprocess.Popen([executable, url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def run_installed_app_flow(
    client_id: str,
    client_secret: str,
    scopes: list[str],
    open_browser: bool = True,
    port: int = 0,
    login_hint: str | None = None,
    timeout: float = float(os.environ.get("MULTIDRIVE_AUTH_TIMEOUT", "300")),
    browser: str = "edge",
) -> TokenResponse:
    """Loopback OAuth with PKCE. Blocks until Google redirects back (or timeout)."""
    verifier = _b64url(secrets.token_bytes(64))
    challenge = _b64url(hashlib.sha256(verifier.encode()).digest())
    state = secrets.token_urlsafe(24)

    server = _AuthServer(("127.0.0.1", port), _CallbackHandler)
    server.expected_state = state
    redirect_uri = f"http://127.0.0.1:{server.server_port}/"
    url = build_auth_url(client_id, redirect_uri, scopes, state, challenge, login_hint)

    browser_name = "Microsoft Edge" if browser == "edge" else "your selected browser"
    print(f"Choose {login_hint or 'the intended Google account'} in {browser_name}:\n")
    print(url + "\n")
    if open_browser:
        try:
            open_authorization_url(url, browser)
        except (AuthError, OSError):
            print("Browser launch failed. Open the printed URL in the selected browser.")
    else:
        print(f"Waiting up to {int(timeout)} s for the redirect to {redirect_uri}")

    try:
        deadline = time.monotonic() + timeout
        while not server.result and time.monotonic() < deadline:
            server.timeout = min(1.0, max(0.01, deadline - time.monotonic()))
            server.handle_request()
    finally:
        server.server_close()

    params = server.result
    if not params:
        raise AuthError("timed out waiting for the authorization redirect")
    if "error" in params:
        if params["error"] == "org_internal":
            raise AuthError(
                "Google's OAuth app is Internal to a Workspace organization, so this "
                "account is blocked. Configure a Desktop client in an External OAuth app; "
                "existing accounts stay connected."
            )
        raise AuthError(f"authorization denied: {params['error']}")
    if params.get("state") != state:
        raise AuthError("state mismatch on the OAuth redirect; aborting")

    return exchange_code_sync(client_id, client_secret, params["code"], redirect_uri, verifier)


def _parse_token_payload(payload: dict) -> TokenResponse:
    if "access_token" not in payload:
        raise AuthError("token endpoint returned no access_token")
    return TokenResponse(
        access_token=payload["access_token"],
        expires_at=_now() + float(payload.get("expires_in", 3600)),
        refresh_token=payload.get("refresh_token"),
        scope=payload.get("scope"),
    )


def _token_error(payload: dict, status: int, alias: str | None) -> AuthError:
    err = payload.get("error", "")
    # error_description is Google's human text; never echo the raw payload, which
    # could carry token material.
    detail = payload.get("error_description", "") or str(err) or f"HTTP {status}"
    if err in _DEAD_GRANT and alias:
        return ReauthRequired(alias, detail)
    return AuthError(f"token endpoint failed ({status}): {detail}")


def exchange_code_sync(
    client_id: str, client_secret: str, code: str, redirect_uri: str, verifier: str
) -> TokenResponse:
    data = {
        "client_id": client_id,
        "client_secret": client_secret,
        "code": code,
        "grant_type": "authorization_code",
        "redirect_uri": redirect_uri,
        "code_verifier": verifier,
    }
    resp = httpx.post(config.TOKEN_URI, data=data, timeout=30.0)
    payload = _safe_json(resp)
    if resp.status_code >= 400:
        raise _token_error(payload, resp.status_code, None)
    token = _parse_token_payload(payload)
    if not token.refresh_token:
        raise AuthError(
            "Google returned no refresh token. Re-run with a fresh consent screen, or "
            "revoke the app at myaccount.google.com/permissions and try again."
        )
    return token


def _safe_json(resp: httpx.Response) -> dict:
    try:
        return resp.json()
    except Exception:
        return {"error": "non_json_response", "error_description": resp.text[:300]}


async def refresh_access_token(
    client: httpx.AsyncClient,
    client_id: str,
    client_secret: str,
    refresh_token: str,
    alias: str | None = None,
) -> TokenResponse:
    resp = await client.post(
        config.TOKEN_URI,
        data={
            "client_id": client_id,
            "client_secret": client_secret,
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        },
        timeout=30.0,
    )
    payload = _safe_json(resp)
    if resp.status_code >= 400:
        raise _token_error(payload, resp.status_code, alias)
    token = _parse_token_payload(payload)
    # Google usually omits it on refresh; keep the one we already hold.
    token.refresh_token = token.refresh_token or refresh_token
    return token


# --------------------------------------------------------------------------- #
# Domain-wide delegation (Workspace only): a service account, authorized once by a
# Workspace admin, mints drive.readonly tokens for a named user. No refresh token.
# --------------------------------------------------------------------------- #

def load_service_account(path: str | Path) -> dict:
    info = json.loads(Path(path).expanduser().read_text(encoding="utf-8"))
    for key in ("client_email", "private_key"):
        if key not in info:
            raise ConfigError(f"{path} is not a service account key file (missing {key!r})")
    return info


def sign_assertion(info: dict, scopes: list[str], subject: str, lifetime: int = 3600) -> str:
    """RS256 JWT that trades for an access token on `subject`'s behalf."""
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding

    now = int(_now())
    header = {"alg": "RS256", "typ": "JWT", "kid": info.get("private_key_id")}
    claims = {
        "iss": info["client_email"],
        "scope": " ".join(scopes),
        "aud": config.TOKEN_URI,
        "iat": now,
        "exp": now + lifetime,
        "sub": subject,
    }
    signing_input = ".".join(
        _b64url(json.dumps(part, separators=(",", ":")).encode()) for part in (header, claims)
    ).encode()
    key = serialization.load_pem_private_key(info["private_key"].encode(), password=None)
    signature = key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
    return f"{signing_input.decode()}.{_b64url(signature)}"


async def delegated_access_token(
    client: httpx.AsyncClient,
    info: dict,
    scopes: list[str],
    subject: str,
    alias: str | None = None,
) -> TokenResponse:
    # Always config.TOKEN_URI (never the key file's token_uri) so the transport
    # guard's OAuth-only POST allowance still holds.
    resp = await client.post(
        config.TOKEN_URI,
        data={
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": sign_assertion(info, scopes, subject),
        },
        timeout=30.0,
    )
    payload = _safe_json(resp)
    if resp.status_code >= 400:
        if "unauthorized_client" in str(payload.get("error", "")):
            raise AuthError(
                f"domain-wide delegation is not authorized for {subject!r}: "
                f"{payload.get('error_description', '')}. In admin.google.com > Security > "
                "API controls > Domain-wide delegation, grant the service account's client "
                f"id the scope {' '.join(scopes)}"
            )
        raise _token_error(payload, resp.status_code, None)
    return _parse_token_payload(payload)


async def revoke(client: httpx.AsyncClient, token: str) -> bool:
    resp = await client.post(config.REVOKE_URI, data={"token": token}, timeout=30.0)
    return resp.status_code < 400
