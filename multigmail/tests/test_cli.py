"""CLI wiring, including the paths that move credentials between machines."""

from __future__ import annotations

import json

import httpx
import pytest

from conftest import FakeMessage, assert_private_file, make_account
from multigmail import cli, config
from multigmail.errors import ConfigError
from multigmail.http import HttpClient
from multigmail.oauth import TokenResponse
from multigmail.store import DELEGATED, AccountStore

DAY = 86_400_000


@pytest.fixture
def cli_net(google, monkeypatch):
    """Route every CLI-created HTTP client at the fake backend."""

    def factory(*_args, **_kwargs):
        return HttpClient(httpx.AsyncClient(transport=google.transport()))

    monkeypatch.setattr(cli, "HttpClient", factory)
    return google


def test_alias_validation_rejects_the_uid_separator():
    with pytest.raises(ConfigError, match="no ':'"):
        cli._check_alias("work:1")
    assert cli._check_alias("work.personal_2@x-y") == "work.personal_2@x-y"


def test_auth_add_stores_the_refresh_token_and_reuses_configured_client(
    home, monkeypatch, capsys, tmp_path
):
    secrets_file = tmp_path / "client.json"
    secrets_file.write_text(json.dumps({"installed": {"client_id": "cid", "client_secret": "sec"}}))
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "rt-work")
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))

    assert cli.main([
        "auth", "configure", "--client-secrets", str(secrets_file), "--audience", "external"
    ]) == 0
    assert cli.main(["auth", "add", "--alias", "work"]) == 0
    stored = AccountStore().get("work")
    assert stored.refresh_token == "rt-work" and stored.client_id == "cid"

    # Second mailbox: no client file, no re-registration -- the stored client is reused.
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at2", 0, "rt-home")
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("home@example.com"))
    assert cli.main(["auth", "add", "--alias", "home"]) == 0
    assert AccountStore().get("home").client_id == "cid"
    assert "configured OAuth client" in capsys.readouterr().out


def test_new_account_does_not_silently_reuse_legacy_work_client(home, monkeypatch):
    store = AccountStore()
    store.add(make_account("work"))
    before = store.file.path.read_bytes()
    def unexpected(*args, **kwargs):
        pytest.fail("must reject missing client configuration before opening a browser")
    monkeypatch.setattr(cli, "run_installed_app_flow", unexpected)
    assert cli.main(["auth", "add", "--alias", "personal", "--email", "person@gmail.com"]) == 2
    assert store.file.path.read_bytes() == before


def test_expected_email_is_checked_against_google_before_any_save(home, monkeypatch, capsys):
    store = AccountStore()
    store.add(make_account("work"))
    before = store.file.path.read_bytes()
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "wrong-rt")
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("wrong@gmail.com"))
    assert cli.main([
        "auth", "add", "--alias", "personal", "--email", "wanted@gmail.com",
        "--client-account", "work", "--no-browser",
    ]) == 2
    assert "wrong@gmail.com" in capsys.readouterr().err
    assert store.file.path.read_bytes() == before


def test_reauth_preserves_original_account_on_wrong_identity(home, monkeypatch):
    store = AccountStore()
    store.add(make_account("work"))
    before = store.file.path.read_bytes()
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "wrong-rt")
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("wrong@gmail.com"))
    assert cli.main(["auth", "add", "--alias", "work", "--reauth", "--no-browser"]) == 2
    assert store.file.path.read_bytes() == before


def test_internal_default_client_rejects_personal_mail_before_browser(home, tmp_path, monkeypatch):
    path = tmp_path / "client.json"
    path.write_text(json.dumps({"installed": {"client_id": "cid", "client_secret": "sec"}}))
    assert cli.main([
        "auth", "configure", "--client-secrets", str(path), "--audience", "internal",
        "--domain", "example.com",
    ]) == 0
    def unexpected(*args, **kwargs):
        pytest.fail("must reject incompatible configured audience before browser")
    monkeypatch.setattr(cli, "run_installed_app_flow", unexpected)
    assert cli.main(["auth", "add", "--email", "someone@gmail.com"]) == 2


def test_write_scopes_are_rejected_before_authorization(home, monkeypatch):
    def unexpected(*args, **kwargs):
        pytest.fail("must reject write scopes before authorization")
    monkeypatch.setattr(cli, "run_installed_app_flow", unexpected)
    assert cli.main([
        "auth", "add", "--client-id", "cid", "--client-secret", "sec",
        "--scopes", "https://www.googleapis.com/auth/gmail.modify",
    ]) == 2


def test_three_verified_logins_persist_and_search_together(
    home, cli_net, monkeypatch, tmp_path, capsys
):
    path = tmp_path / "client.json"
    path.write_text(json.dumps({"installed": {"client_id": "external", "client_secret": "sec"}}))
    cli.main(["auth", "configure", "--client-secrets", str(path), "--audience", "external"])
    aliases = ["work", "personal", "third"]
    for alias in aliases:
        cli_net.add_mailbox(alias, [FakeMessage(alias + "1", (aliases.index(alias) + 1) * DAY,
                                               subject="Dentist appointment")])

    def authorize(*args, **kwargs):
        alias = kwargs["login_hint"].split("@")[0]
        assert kwargs["browser"] == config.DEFAULT_BROWSER
        return TokenResponse(f"at-{alias}-initial", 0, f"rt-{alias}")

    async def profile(token):
        async with httpx.AsyncClient(transport=cli_net.transport()) as client:
            response = await client.get(
                "https://gmail.googleapis.com/gmail/v1/users/me/profile",
                headers={"Authorization": "Bearer " + token},
            )
            return response.json()["emailAddress"]

    monkeypatch.setattr(cli, "run_installed_app_flow", authorize)
    monkeypatch.setattr(cli, "_profile_email", profile)
    for alias in aliases:
        previous = {a.alias: a.refresh_token for a in AccountStore().list()}
        assert cli.main(["auth", "add", "--alias", alias, "--email", alias + "@example.com"]) == 0
        assert all(AccountStore().get(k).refresh_token == v for k, v in previous.items())
    capsys.readouterr()
    assert cli.main(["auth", "test", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["healthy"] == 3
    minted = len(cli_net.token_calls)
    assert cli.main(["search", "Dentist", "--json"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert [r["acct"] for r in result["results"]] == ["third", "personal", "work"]
    assert len(cli_net.token_calls) == minted  # fresh runtime loads persisted tokens


def test_duplicate_alias_fails_before_browser(home, monkeypatch):
    AccountStore().add(make_account("work"))
    def unexpected(*args, **kwargs):
        pytest.fail("alias collision must be detected before opening browser")
    monkeypatch.setattr(cli, "run_installed_app_flow", unexpected)
    assert cli.main(["auth", "add", "--alias", "work"]) == 2


def _fake_email(address: str):
    async def _inner(_token: str) -> str:
        return address

    return _inner


@pytest.mark.parametrize(
    ("actual", "expected", "result"),
    [
        ("work@example.com", "WORK@example.com", 0),
        ("personal@example.com", "work@example.com", 2),
        ("", "work@example.com", 2),
    ],
)
def test_auth_add_verifies_expected_identity_before_storing(
    home, monkeypatch, actual, expected, result
):
    AccountStore().add(make_account("existing"))
    before = AccountStore().file.path.read_bytes()
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "rt")
    )
    original_client = httpx.AsyncClient

    def profile(request):
        assert request.url.path.endswith("/users/me/profile")
        assert request.headers["Authorization"] == "Bearer at"
        return httpx.Response(200, json={"emailAddress": actual})

    monkeypatch.setattr(
        cli.httpx, "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(profile), **kwargs),
    )
    # New aliases never silently inherit another mailbox's OAuth client (see
    # test_new_account_does_not_silently_reuse_legacy_work_client): select it.
    assert cli.main([
        "auth", "add", "--alias", "new", "--email", expected, "--client-account", "existing"
    ]) == result
    if result == 0:
        assert AccountStore().get("new").email == actual
    else:
        assert AccountStore().file.path.read_bytes() == before


def test_email_hint_cannot_bypass_duplicate_mailbox_check(home, monkeypatch):
    AccountStore().add(make_account("work"))
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "rt")
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    # New aliases never silently inherit another mailbox's OAuth client (see
    # test_new_account_does_not_silently_reuse_legacy_work_client): select it.
    assert cli.main([
        "auth", "add", "--alias", "duplicate", "--email", "personal@example.com",
        "--client-account", "work",
    ]) == 2
    assert AccountStore().aliases() == ["work"]


def test_auth_add_without_a_client_explains_how_to_get_one(home, monkeypatch):
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "rt")
    )
    with pytest.raises(ConfigError, match="Desktop app"):
        cli.cmd_auth_add(
            cli.build_parser().parse_args(["auth", "add", "--alias", "solo"])
        )


def test_alias_defaults_to_the_mailbox_local_part(home, monkeypatch, tmp_path):
    secrets_file = tmp_path / "client.json"
    secrets_file.write_text(json.dumps({"installed": {"client_id": "c", "client_secret": "s"}}))
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "rt")
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("finance.team@corp.com"))
    cli.main(["auth", "add", "--client-secrets", str(secrets_file)])
    assert AccountStore().get("finance.team").email == "finance.team@corp.com"


def test_delegate_attaches_many_mailboxes_in_one_command(home, tmp_path, capsys):
    from test_oauth import _service_account

    _, sa_path, _ = _service_account(tmp_path)
    subjects = tmp_path / "people.txt"
    subjects.write_text("# team\nann@corp.com\nbob@corp.com\n\n")

    code = cli.main(
        ["auth", "delegate", "--service-account", str(sa_path), "--subjects-file", str(subjects)]
    )
    assert code == 0
    store = AccountStore()
    assert sorted(store.aliases()) == ["ann", "bob"]
    assert store.get("ann").auth_type == DELEGATED
    assert store.get("ann").subject == "ann@corp.com"
    assert "admin console" in capsys.readouterr().out


def test_auth_list_and_remove(home, capsys):
    store = AccountStore()
    store.add(make_account("work"))
    store.update("work", needs_reauth=True)

    cli.main(["auth", "list"])
    assert "NEEDS-REAUTH" in capsys.readouterr().out

    cli.main(["auth", "list", "--json"])
    assert json.loads(capsys.readouterr().out)[0]["alias"] == "work"

    cli.main(["auth", "remove", "work"])
    assert AccountStore().aliases() == []


def test_export_import_moves_accounts_without_a_browser(home, tmp_path, capsys, monkeypatch):
    AccountStore().add(make_account("work"))
    bundle = tmp_path / "creds.json"
    assert cli.main(["export", "--out", str(bundle), "--plaintext"]) == 0
    assert "rt-work" in bundle.read_text()

    # A different machine: fresh state directory, same bundle.
    monkeypatch.setenv("MULTIGMAIL_HOME", str(tmp_path / "other"))
    assert AccountStore().aliases() == []
    assert cli.main(["import", str(bundle)]) == 0
    assert AccountStore().get("work").refresh_token == "rt-work"
    assert "no browser round-trip" in capsys.readouterr().out


def test_encrypted_export_round_trips(home, tmp_path, monkeypatch):
    from cryptography.fernet import Fernet

    monkeypatch.setenv("MULTIGMAIL_MASTER_KEY", Fernet.generate_key().decode())
    AccountStore().add(make_account("work"))
    bundle = tmp_path / "creds.enc"
    cli.main(["export", "--out", str(bundle)])
    assert b"rt-work" not in bundle.read_bytes()

    monkeypatch.setenv("MULTIGMAIL_HOME", str(tmp_path / "other"))
    cli.main(["import", str(bundle)])
    assert AccountStore().get("work").refresh_token == "rt-work"


def test_search_prints_results_and_reports_broken_accounts(home, cli_net, capsys):
    store = AccountStore()
    store.add(make_account("work"))
    store.add(make_account("dead"))
    cli_net.add_mailbox("work", [FakeMessage("w1", 2 * DAY, subject="Budget")])
    cli_net.add_mailbox("dead", [FakeMessage("d1", 3 * DAY)])
    cli_net.dead_grants.add("dead")

    assert cli.main(["search", "Budget", "-n", "5"]) == 0
    out = capsys.readouterr()
    assert "[work]" in out.out and "Budget" in out.out and "work:w1" in out.out
    assert "! dead" in out.err


def test_search_json_and_read(home, cli_net, capsys):
    AccountStore().add(make_account("work"))
    cli_net.add_mailbox("work", [FakeMessage("w1", DAY, thread_id="t1", body="hello there")])

    cli.main(["search", "--json"])
    assert json.loads(capsys.readouterr().out)["results"][0]["uid"] == "work:w1"

    cli.main(["read", "work:w1", "--json"])
    assert json.loads(capsys.readouterr().out)["body"] == "hello there"

    cli.main(["read", "work:t1", "--thread", "--json"])
    assert json.loads(capsys.readouterr().out)["count"] == 1


def test_auth_test_exit_code_signals_unhealthy_accounts(home, cli_net):
    store = AccountStore()
    store.add(make_account("work"))
    store.add(make_account("dead"))
    cli_net.add_mailbox("work", [])
    cli_net.add_mailbox("dead", [])
    cli_net.dead_grants.add("dead")

    assert cli.main(["auth", "test", "--json"]) == 1
    assert cli.main(["auth", "test", "work", "--json"]) == 0


def test_labels_command(home, cli_net, capsys):
    AccountStore().add(make_account("work"))
    cli_net.add_mailbox("work", [])
    cli.main(["labels", "--json"])
    assert json.loads(capsys.readouterr().out)["accounts"]["work"][0]["id"] == "INBOX"


def test_keygen_prints_a_usable_key(capsys):
    from cryptography.fernet import Fernet

    cli.main(["keygen"])
    Fernet(capsys.readouterr().out.strip().encode())


def test_unknown_account_is_a_clean_error(home, cli_net, capsys):
    AccountStore().add(make_account("work"))
    cli_net.add_mailbox("work", [])
    assert cli.main(["search", "-a", "ghost"]) == 2
    assert "no account 'ghost'" in capsys.readouterr().err


def test_plaintext_export_is_never_world_readable(home, tmp_path):
    AccountStore().add(make_account("work"))
    bundle = tmp_path / "creds.json"
    cli.main(["export", "--out", str(bundle), "--plaintext"])
    assert_private_file(bundle)


def test_delegate_alias_flag_applies_only_to_a_single_mailbox(home, tmp_path):
    from test_oauth import _service_account

    _, sa_path, _ = _service_account(tmp_path)
    cli.main(
        [
            "auth", "delegate", "--service-account", str(sa_path),
            "--subject", "ann@corp.com", "--alias", "finance",
        ]
    )
    assert AccountStore().get("finance").subject == "ann@corp.com"

    cli.main(
        [
            "auth", "delegate", "--service-account", str(sa_path),
            "--subject", "bob@corp.com", "--subject", "cat@corp.com", "--alias", "ignored",
        ]
    )
    aliases = AccountStore().aliases()
    assert "bob" in aliases and "cat" in aliases and "ignored" not in aliases


def _sa(tmp_path):
    from test_oauth import _service_account

    return str(_service_account(tmp_path)[1])


def test_delegate_never_replaces_an_existing_oauth_mailbox(home, tmp_path, capsys):
    """Overwriting would discard a working refresh token: the opposite of the point."""
    AccountStore().add(make_account("alice"))
    code = cli.main(
        ["auth", "delegate", "--service-account", _sa(tmp_path), "--subject", "alice@corp.com"]
    )
    assert code == 2
    kept = AccountStore().get("alice")
    assert kept.auth_type != DELEGATED and kept.refresh_token == "rt-alice"
    assert "--alias" in capsys.readouterr().err


def test_delegate_rerun_for_the_same_mailbox_updates_in_place(home, tmp_path):
    args = ["auth", "delegate", "--service-account", _sa(tmp_path), "--subject", "ann@corp.com"]
    assert cli.main(args) == 0
    assert cli.main([*args, "--note", "again"]) == 0
    assert AccountStore().get("ann").note == "again"


def test_delegate_batch_with_clashing_aliases_attaches_nothing(home, tmp_path):
    people = tmp_path / "people.txt"
    people.write_text("alice@a.com\nbob@a.com\nalice@b.com\n")
    code = cli.main(
        ["auth", "delegate", "--service-account", _sa(tmp_path), "--subjects-file", str(people)]
    )
    assert code == 2
    assert AccountStore().aliases() == []


def test_reauth_refuses_to_repoint_an_alias_at_a_different_mailbox(home, monkeypatch):
    AccountStore().add(make_account("work"))
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "rt-new")
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("stranger@example.com"))

    assert cli.main(["auth", "add", "--alias", "work", "--reauth"]) == 2
    kept = AccountStore().get("work")
    assert kept.email == "work@example.com" and kept.refresh_token == "rt-work"

    # Re-authorizing the same mailbox is what --reauth is for.
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main(["auth", "add", "--alias", "work", "--reauth"]) == 0
    assert AccountStore().get("work").refresh_token == "rt-new"


def test_profile_lookup_retries_a_transient_failure(home, cli_net, monkeypatch):
    async def no_sleep(_d):
        return None

    monkeypatch.setattr("multigmail.http.asyncio.sleep", no_sleep)
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at-fresh-1", 0, "rt")
    )
    AccountStore().add(make_account("existing"))
    cli_net.force_status["fresh"] = [503]

    # New aliases never silently inherit another mailbox's OAuth client (see
    # test_new_account_does_not_silently_reuse_legacy_work_client): select it.
    assert cli.main(["auth", "add", "--alias", "fresh", "--client-account", "existing"]) == 0
    assert AccountStore().get("fresh").email == "fresh@example.com"


def test_profile_lookup_failure_is_a_clean_error_and_stores_nothing(
    home, cli_net, monkeypatch, capsys
):
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at-fresh-1", 0, "rt")
    )
    AccountStore().add(make_account("existing"))
    cli_net.force_status["fresh"] = [403]

    # New aliases never silently inherit another mailbox's OAuth client (see
    # test_new_account_does_not_silently_reuse_legacy_work_client): select it.
    assert cli.main(["auth", "add", "--alias", "fresh", "--client-account", "existing"]) == 2
    assert "no account was stored" in capsys.readouterr().err
    assert AccountStore().aliases() == ["existing"]


def test_remove_also_drops_the_cached_access_token(home):
    from multigmail.crypto import SecretFile

    AccountStore().add(make_account("work"))
    cache = SecretFile(config.token_cache_path())
    cache.write({"work": {"access_token": "live", "expires_at": 9e12, "fp": "x"}})

    assert cli.main(["auth", "remove", "work"]) == 0
    assert "work" not in cache.read({})


# --------------------------------------------------------------------------- #
# scope validation: gmail.readonly required, gmail.compose optional (drafts only)
# --------------------------------------------------------------------------- #

READONLY = "https://www.googleapis.com/auth/gmail.readonly"
EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email"
COMPOSE = "https://www.googleapis.com/auth/gmail.compose"


def test_scope_validation_defaults_and_drafts():
    assert cli._readonly_scopes(None) == [READONLY, EMAIL_SCOPE]
    assert cli._readonly_scopes(None, drafts=True) == [READONLY, EMAIL_SCOPE, COMPOSE]
    assert cli._readonly_scopes(f"{READONLY},{COMPOSE}") == [READONLY, COMPOSE]
    assert cli._readonly_scopes(READONLY, drafts=True) == [READONLY, COMPOSE]


@pytest.mark.parametrize(
    "raw",
    [
        COMPOSE,  # compose alone: readonly is still required
        f"{READONLY},https://www.googleapis.com/auth/gmail.send",
        f"{READONLY},https://www.googleapis.com/auth/gmail.modify",
        f"{READONLY},https://mail.google.com/",
    ],
)
def test_scope_validation_rejects_anything_beyond_read_and_compose(raw):
    with pytest.raises(ConfigError):
        cli._readonly_scopes(raw)


def _secrets(tmp_path):
    path = tmp_path / "client.json"
    path.write_text(json.dumps({"installed": {"client_id": "c", "client_secret": "s"}}))
    return str(path)


def test_auth_add_drafts_requests_compose_and_stores_it(home, monkeypatch, tmp_path):
    requested = {}

    def authorize(client_id, client_secret, scopes, **kwargs):
        requested["scopes"] = list(scopes)
        return TokenResponse("at", 0, "rt", scope=" ".join([*scopes, "openid"]))

    monkeypatch.setattr(cli, "run_installed_app_flow", authorize)
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main([
        "auth", "add", "--alias", "work", "--client-secrets", _secrets(tmp_path), "--drafts"
    ]) == 0
    assert requested["scopes"] == [READONLY, EMAIL_SCOPE, COMPOSE]
    assert AccountStore().get("work").scopes == [READONLY, EMAIL_SCOPE, COMPOSE]


def test_auth_add_without_drafts_stays_read_only(home, monkeypatch, tmp_path):
    def authorize(client_id, client_secret, scopes, **kwargs):
        assert COMPOSE not in scopes
        return TokenResponse("at", 0, "rt", scope=" ".join([*scopes, "openid"]))

    monkeypatch.setattr(cli, "run_installed_app_flow", authorize)
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main(["auth", "add", "--alias", "work", "--client-secrets", _secrets(tmp_path)]) == 0
    assert AccountStore().get("work").scopes == [READONLY, EMAIL_SCOPE]


def test_auth_add_drafts_fails_if_google_withholds_compose(home, monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(
        cli, "run_installed_app_flow",
        lambda *a, **k: TokenResponse("at", 0, "rt", scope=f"{READONLY} {EMAIL_SCOPE} openid"),
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main([
        "auth", "add", "--alias", "work", "--client-secrets", _secrets(tmp_path), "--drafts"
    ]) == 2
    err = capsys.readouterr().err
    assert "not granted" in err and "Google granted:" in err
    assert AccountStore().list() == []


MODIFY = "https://www.googleapis.com/auth/gmail.modify"
SETTINGS_BASIC = "https://www.googleapis.com/auth/gmail.settings.basic"


def test_manage_selects_manage_scopes():

    assert cli._readonly_scopes(None, manage=True) == list(config.MANAGE_SCOPES)
    assert cli._readonly_scopes(None, manage=True) == [
        READONLY, EMAIL_SCOPE, COMPOSE, MODIFY, SETTINGS_BASIC
    ]
    with pytest.raises(ConfigError):  # manage scopes only arrive via --manage
        cli._readonly_scopes(f"{READONLY},{MODIFY},{SETTINGS_BASIC}")


def test_auth_add_reauth_manage_requests_and_stores_manage_scopes(home, monkeypatch, tmp_path):

    store = AccountStore()
    store.add(make_account("work"))
    requested = {}

    def authorize(client_id, client_secret, scopes, **kwargs):
        requested["scopes"] = list(scopes)
        return TokenResponse("at", 0, "rt-new", scope=" ".join([*scopes, "openid"]))

    monkeypatch.setattr(cli, "run_installed_app_flow", authorize)
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main([
        "auth", "add", "--alias", "work", "--email", "work@example.com", "--reauth",
        "--manage", "--browser", "edge",
    ]) == 0
    assert requested["scopes"] == list(config.MANAGE_SCOPES)
    assert AccountStore().get("work").scopes == list(config.MANAGE_SCOPES)


def test_auth_add_manage_fails_if_google_withholds_modify(home, monkeypatch, tmp_path, capsys):
    granted = f"{READONLY} {EMAIL_SCOPE} {COMPOSE} {SETTINGS_BASIC}"
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "rt", scope=granted)
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main([
        "auth", "add", "--alias", "work", "--client-secrets", _secrets(tmp_path), "--manage"
    ]) == 2
    assert "Manage access" in capsys.readouterr().err
    assert AccountStore().list() == []


def test_granted_send_scope_is_rejected_and_named(home, monkeypatch, tmp_path, capsys):
    granted = f"{READONLY} https://www.googleapis.com/auth/gmail.send"
    monkeypatch.setattr(
        cli, "run_installed_app_flow", lambda *a, **k: TokenResponse("at", 0, "rt", scope=granted)
    )
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main(["auth", "add", "--alias", "work", "--client-secrets", _secrets(tmp_path)]) == 2
    assert f"Google granted: {granted}" in capsys.readouterr().err
    assert AccountStore().list() == []
