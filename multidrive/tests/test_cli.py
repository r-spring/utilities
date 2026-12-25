"""CLI wiring: client configuration (incl. multigmail import), account add/show/remove, status."""

from __future__ import annotations

import json

import httpx
import pytest
from cryptography.fernet import Fernet

from conftest import FakeFile, assert_private_file, make_account
from multidrive import cli, config
from multidrive.client_config import client_file, project_number
from multidrive.crypto import SecretFile
from multidrive.errors import ConfigError
from multidrive.http import HttpClient
from multidrive.oauth import TokenResponse
from multidrive.store import AccountStore

READONLY = "https://www.googleapis.com/auth/drive.readonly"
CLIENT_ID = "123456789012-abcdef.apps.googleusercontent.com"
SECRET = "GOCSPX-super-secret-value"


@pytest.fixture
def cli_net(google, monkeypatch):
    """Route every CLI-created HTTP client at the fake backend."""

    def factory(*_args, **_kwargs):
        return HttpClient(httpx.AsyncClient(transport=google.transport()))

    monkeypatch.setattr(cli, "HttpClient", factory)
    return google


def _fake_email(address: str):
    async def _inner(_token: str) -> str:
        return address

    return _inner


def _secrets(tmp_path, client_id=CLIENT_ID, secret=SECRET) -> str:
    path = tmp_path / "client.json"
    path.write_text(json.dumps({"installed": {"client_id": client_id, "client_secret": secret}}))
    return str(path)


def _fake_multigmail(tmp_path, key: bytes | None = None, record: dict | None = None):
    """A temp multigmail home laid out exactly as multigmail writes it."""
    src = tmp_path / "multigmail-home"
    src.mkdir()
    key = key or Fernet.generate_key()
    (src / "master.key").write_bytes(key)
    record = record or {"client_id": CLIENT_ID, "client_secret": SECRET,
                        "audience": "external", "domain": ""}
    SecretFile(src / "oauth-client.enc", key).write(record)
    return src, key


def test_project_number_is_the_client_id_prefix():
    assert project_number(CLIENT_ID) == "123456789012"
    assert project_number("not-a-client") is None
    assert project_number(None) is None


def test_configure_from_client_secrets_is_encrypted_and_private(home, tmp_path, capsys):
    assert cli.main(["auth", "configure", "--client-secrets", _secrets(tmp_path),
                     "--audience", "external"]) == 0
    raw = client_file().path.read_bytes()
    assert SECRET.encode() not in raw
    assert_private_file(client_file().path)
    assert SECRET not in capsys.readouterr().out


def test_configure_from_client_secrets_requires_an_audience(home, tmp_path):
    assert cli.main(["auth", "configure", "--client-secrets", _secrets(tmp_path)]) == 2


def test_import_multigmail_client_from_a_master_key_store(home, tmp_path, capsys):
    src, key = _fake_multigmail(tmp_path)
    before = sorted(p.name for p in src.iterdir())
    assert cli.main(["auth", "configure", "--import-multigmail", str(src)]) == 0
    out = capsys.readouterr().out
    assert "123456789012" in out and SECRET not in out
    record = client_file().read()
    assert record["client_id"] == CLIENT_ID and record["client_secret"] == SECRET
    assert record["audience"] == "external"
    # multidrive re-encrypted it under its OWN key, and never wrote into multigmail's home.
    assert (config.home() / "master.key").read_bytes().strip() != key
    assert sorted(p.name for p in src.iterdir()) == before
    assert SECRET.encode() not in client_file().path.read_bytes()


def test_import_multigmail_defaults_to_multigmail_home_env(home, tmp_path, monkeypatch):
    src, _ = _fake_multigmail(tmp_path)
    monkeypatch.setenv("MULTIGMAIL_HOME", str(src))
    assert cli.main(["auth", "configure", "--import-multigmail"]) == 0
    assert client_file().read()["client_id"] == CLIENT_ID


def test_import_multigmail_honors_its_master_key_env(home, tmp_path, monkeypatch):
    src, key = _fake_multigmail(tmp_path)
    (src / "master.key").unlink()
    monkeypatch.setenv("MULTIGMAIL_MASTER_KEY", key.decode())
    assert cli.main(["auth", "configure", "--import-multigmail", str(src)]) == 0
    assert client_file().read()["client_secret"] == SECRET


def test_import_multigmail_honors_its_passphrase(home, tmp_path, monkeypatch):
    from multidrive.crypto import _scrypt

    src = tmp_path / "pp-home"
    src.mkdir()
    salt = b"0123456789abcdef"
    (src / "salt.bin").write_bytes(salt)
    key = _scrypt("horse battery", salt)
    SecretFile(src / "oauth-client.enc", key).write(
        {"client_id": CLIENT_ID, "client_secret": SECRET, "audience": "external", "domain": ""}
    )
    monkeypatch.setenv("MULTIGMAIL_PASSPHRASE", "horse battery")
    assert cli.main(["auth", "configure", "--import-multigmail", str(src)]) == 0


def test_import_multigmail_with_the_wrong_key_fails_cleanly(home, tmp_path, monkeypatch, capsys):
    src, _ = _fake_multigmail(tmp_path)
    (src / "master.key").write_bytes(Fernet.generate_key())
    assert cli.main(["auth", "configure", "--import-multigmail", str(src)]) == 2
    assert "cannot decrypt" in capsys.readouterr().err
    assert not client_file().path.exists()


def test_import_multigmail_missing_store_explains(home, tmp_path, capsys):
    assert cli.main(["auth", "configure", "--import-multigmail", str(tmp_path / "nope")]) == 2
    assert "not found" in capsys.readouterr().err


def test_auth_add_verifies_identity_and_saves_readonly(home, tmp_path, monkeypatch, capsys):
    requested = {}

    def authorize(client_id, client_secret, scopes, **kwargs):
        requested.update(scopes=list(scopes), **kwargs)
        return TokenResponse("at", 0, "rt-work", scope=f"{READONLY} openid email profile")

    cli.main(["auth", "configure", "--client-secrets", _secrets(tmp_path), "--audience",
              "external"])
    monkeypatch.setattr(cli, "run_installed_app_flow", authorize)
    monkeypatch.setattr(cli, "_profile_email", _fake_email("person@example.com"))
    assert cli.main(["auth", "add", "--alias", "work", "--email", "person@example.com",
                     "--no-browser"]) == 0
    assert requested["scopes"] == [READONLY]
    assert requested["open_browser"] is False
    assert requested["login_hint"] == "person@example.com"
    stored = AccountStore().get("work")
    assert stored.scopes == [READONLY] and stored.refresh_token == "rt-work"
    assert stored.client_id == CLIENT_ID
    assert SECRET not in capsys.readouterr().out


def test_adding_a_second_account_never_touches_the_first(home, tmp_path, monkeypatch):
    cli.main(["auth", "configure", "--client-secrets", _secrets(tmp_path), "--audience",
              "external"])
    for alias, email in (("work", "person@example.com"), ("personal", "me@gmail.com")):
        previous = {a.alias: a.refresh_token for a in AccountStore().list()}
        monkeypatch.setattr(cli, "run_installed_app_flow",
                            lambda *a, alias=alias, **k: TokenResponse("at", 0, f"rt-{alias}"))
        monkeypatch.setattr(cli, "_profile_email", _fake_email(email))
        assert cli.main(["auth", "add", "--alias", alias, "--email", email]) == 0
        assert all(AccountStore().get(k).refresh_token == v for k, v in previous.items())
    assert AccountStore().aliases() == ["personal", "work"]


def test_wrong_identity_is_rejected_before_any_save(home, tmp_path, monkeypatch, capsys):
    AccountStore().add(make_account("work"))
    before = AccountStore().file.path.read_bytes()
    monkeypatch.setattr(cli, "run_installed_app_flow",
                        lambda *a, **k: TokenResponse("at", 0, "rt-x"))
    monkeypatch.setattr(cli, "_profile_email", _fake_email("wrong@gmail.com"))
    assert cli.main(["auth", "add", "--alias", "personal", "--email", "wanted@gmail.com",
                     "--client-secrets", _secrets(tmp_path)]) == 2
    assert "wrong@gmail.com" in capsys.readouterr().err
    assert AccountStore().file.path.read_bytes() == before


@pytest.mark.parametrize(
    "granted",
    [
        "https://www.googleapis.com/auth/drive",
        f"{READONLY} https://www.googleapis.com/auth/drive.file",
        f"{READONLY} https://www.googleapis.com/auth/gmail.readonly",
    ],
)
def test_a_granted_write_or_foreign_scope_is_rejected(home, tmp_path, monkeypatch, capsys,
                                                      granted):
    monkeypatch.setattr(cli, "run_installed_app_flow",
                        lambda *a, **k: TokenResponse("at", 0, "rt", scope=granted))
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main(["auth", "add", "--alias", "work",
                     "--client-secrets", _secrets(tmp_path)]) == 2
    assert "Google granted:" in capsys.readouterr().err
    assert AccountStore().list() == []


def test_duplicate_alias_fails_before_browser(home, monkeypatch):
    AccountStore().add(make_account("work"))
    monkeypatch.setattr(cli, "run_installed_app_flow",
                        lambda *a, **k: pytest.fail("browser must not open"))
    assert cli.main(["auth", "add", "--alias", "work"]) == 2


def test_add_without_a_client_explains_import(home, monkeypatch):
    monkeypatch.setattr(cli, "run_installed_app_flow",
                        lambda *a, **k: pytest.fail("browser must not open"))
    with pytest.raises(ConfigError, match="import-multigmail"):
        cli.cmd_auth_add(cli.build_parser().parse_args(["auth", "add", "--alias", "solo"]))


def test_alias_validation_rejects_the_uid_separator():
    with pytest.raises(ConfigError, match="no ':'"):
        cli._check_alias("work:1")


def test_auth_show_reports_project_number_but_never_secrets(home, tmp_path, capsys):
    cli.main(["auth", "configure", "--client-secrets", _secrets(tmp_path), "--audience",
              "external"])
    store = AccountStore()
    store.add(make_account("work"))
    store.update("work", needs_reauth=True)
    capsys.readouterr()
    assert cli.main(["auth", "show"]) == 0
    out = capsys.readouterr().out
    assert "123456789012" in out and "NEEDS-REAUTH" in out
    assert cli.main(["auth", "show", "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["client"]["project_number"] == "123456789012"
    blob = json.dumps(data)
    assert SECRET not in blob and "csecret" not in blob and "rt-work" not in blob
    assert CLIENT_ID not in blob


def test_auth_remove(home):
    AccountStore().add(make_account("work"))
    assert cli.main(["auth", "remove", "work"]) == 0
    assert AccountStore().aliases() == []


def test_status_exit_code_signals_unhealthy_accounts(home, cli_net, capsys):
    store = AccountStore()
    store.add(make_account("work"))
    store.add(make_account("dead"))
    cli_net.add_account("work", [FakeFile("w", "x")])
    cli_net.dead_grants.add("dead")
    assert cli.main(["status", "--json"]) == 1
    assert json.loads(capsys.readouterr().out)["healthy"] == 1
    assert cli.main(["status", "work", "--json"]) == 0


async def test_identity_check_maps_a_disabled_drive_api(monkeypatch):
    def handler(_request):
        return httpx.Response(403, json={"error": {
            "code": 403, "message": "Drive API has not been used in project 123456789012",
            "errors": [{"reason": "accessNotConfigured"}]}})

    real = httpx.AsyncClient

    def patched(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real(*args, **kwargs)

    monkeypatch.setattr(cli.httpx, "AsyncClient", patched)
    from multidrive.errors import AuthError

    with pytest.raises(AuthError, match="123456789012") as exc:
        await cli._profile_email("at")
    assert "No account saved" in str(exc.value) and "Enable" in str(exc.value)
