"""Domain-wide delegation: service-account JWT -> drive.readonly token for a user."""

import base64
import json

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from multidrive import config
from multidrive.errors import AuthError
from multidrive.oauth import delegated_access_token, load_service_account, sign_assertion
from multidrive.store import DELEGATED, Account, AccountStore


def _sa(tmp_path):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    info = {
        "type": "service_account",
        "client_email": "reader@proj.iam.gserviceaccount.com",
        "private_key_id": "kid1",
        "private_key": pem,
        "token_uri": "https://evil.example/token",
    }
    path = tmp_path / "sa.json"
    path.write_text(json.dumps(info), encoding="utf-8")
    return info, path, key.public_key()


def _b64d(part):
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def test_assertion_is_valid_rs256_and_targets_google(tmp_path):
    info, path, pub = _sa(tmp_path)
    assert load_service_account(path)["client_email"] == info["client_email"]
    jwt = sign_assertion(info, list(config.SCOPES), "ann@corp.com")
    head, body, sig = jwt.split(".")
    pub.verify(_b64d(sig), f"{head}.{body}".encode(), padding.PKCS1v15(), hashes.SHA256())
    claims = json.loads(_b64d(body))
    assert claims["sub"] == "ann@corp.com"
    assert claims["scope"] == " ".join(config.SCOPES)
    assert claims["aud"] == config.TOKEN_URI  # never the key file's token_uri


async def test_token_exchange_posts_only_to_google(tmp_path):
    info, _, _ = _sa(tmp_path)
    seen = []

    def handler(request):
        seen.append(str(request.url))
        return httpx.Response(200, json={"access_token": "at", "expires_in": 3600})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        token = await delegated_access_token(client, info, list(config.SCOPES), "ann@corp.com")
    assert token.access_token == "at"
    assert seen == [config.TOKEN_URI]


async def test_missing_admin_grant_explains_the_fix(tmp_path):
    info, _, _ = _sa(tmp_path)

    def handler(request):
        return httpx.Response(401, json={"error": "unauthorized_client",
                                         "error_description": "Client is unauthorized"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(AuthError, match="Domain-wide delegation"):
            await delegated_access_token(client, info, list(config.SCOPES), "ann@corp.com")


def test_delegated_account_round_trips_through_store(tmp_path):
    from cryptography.fernet import Fernet

    store = AccountStore(tmp_path / "accounts.enc", key=Fernet.generate_key())
    store.add(Account(alias="ann", email="ann@corp.com", auth_type=DELEGATED,
                      service_account_file="/x/sa.json", subject="ann@corp.com"))
    store.reload()
    acc = store.get("ann")
    assert (acc.auth_type, acc.subject, acc.refresh_token) == (DELEGATED, "ann@corp.com", None)
