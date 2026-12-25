"""Google Contacts (People API) read tier: request shape, read-only guard, scopes, CLI."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from conftest import make_account
from multigmail import cli, config
from multigmail import people as people_module
from multigmail.errors import BadRequest, ConfigError, ForbiddenOperation
from multigmail.oauth import TokenResponse
from multigmail.store import AccountStore

READONLY = config.GMAIL_READONLY_SCOPE
EMAIL_SCOPE = config.USERINFO_EMAIL_SCOPE
CONTACTS = config.CONTACTS_READONLY_SCOPE

SAM = {
    "resourceName": "people/c1",
    "names": [{"displayName": "Sam Example"}],
    "emailAddresses": [{"value": "sam@example.com"}],
    "phoneNumbers": [{"value": "+16045550100"}],
}
JANE = {
    "resourceName": "people/c2",
    "names": [{"displayName": "Jane Other"}],
    "emailAddresses": [{"value": "jane@example.com"}],
}


def grant_contacts(store: AccountStore, alias: str) -> None:
    store.update(alias, scopes=[*config.READONLY_SCOPES, CONTACTS])


# -- request shape and read-only guard ----------------------------------------


async def test_search_sends_one_read_only_request_with_read_mask(google, build, store):
    multi = build(["work"])
    grant_contacts(store, "work")
    google.contacts["work"] = [SAM, JANE]

    out = await multi.contacts_search("sam")

    assert out == {
        "accounts": {
            "work": [
                {
                    "resource": "people/c1",
                    "name": "Sam Example",
                    "emails": ["sam@example.com"],
                    "phones": ["+16045550100"],
                }
            ]
        }
    }
    method, alias, path, params = google.people_calls[-1]
    assert (method, alias, path) == ("GET", "work", "/people:searchContacts")
    assert params["readMask"] == "names,emailAddresses,phoneNumbers"
    assert params["query"] == "sam"


async def test_query_is_required(google, build, store):
    multi = build(["work"])
    grant_contacts(store, "work")
    with pytest.raises(BadRequest):
        await multi.contacts_search("   ")


async def test_people_client_refuses_every_path_but_search(google, build, store):
    multi = build(["work"])
    grant_contacts(store, "work")
    client = multi.people("work")
    for path in ("/people/me/connections", "/people:createContact", "/people:batchCreateContacts"):
        with pytest.raises(ForbiddenOperation):
            await client._get(path, {})
    assert google.people_calls == []  # refused before any request went out


def test_people_module_names_no_write_verb():
    source = Path(people_module.__file__).read_text(encoding="utf-8")
    write = re.compile(
        r"\b(POST|PUT|PATCH|DELETE)\b|createContact|updateContact|deleteContact"
        r"|batchCreate|batchUpdate|batchDelete|deleteContact",
    )
    assert write.search(source) is None


# -- which accounts are searched ----------------------------------------------


async def test_default_search_covers_only_accounts_granted_contacts(google, build, store):
    multi = build(["work", "personal"])
    grant_contacts(store, "work")  # personal keeps mail-only scopes
    google.contacts["work"] = [SAM]
    google.contacts["personal"] = [SAM]

    out = await multi.contacts_search("sam")

    assert set(out["accounts"]) == {"work"}
    assert {alias for _, alias, _, _ in google.people_calls} == {"work"}


async def test_named_account_without_contacts_is_reported_not_skipped(google, build, store):
    multi = build(["work", "personal"])
    grant_contacts(store, "work")

    out = await multi.contacts_search("sam", accounts=["personal"])

    assert "accounts" in out and "personal" not in out["accounts"]
    [err] = out["errors"]
    assert err["acct"] == "personal"
    assert err["code"] == "contacts_not_enabled"
    assert "auth add --alias personal" in err["message"] and "--contacts" in err["message"]
    assert google.people_calls == []


async def test_no_account_with_contacts_gives_a_note(google, build, store):
    multi = build(["work"])
    out = await multi.contacts_search("sam")
    assert out["accounts"] == {}
    assert "--contacts" in out["note"]


# -- scopes -------------------------------------------------------------------


def test_contacts_scope_is_allowed_but_opt_in():
    assert CONTACTS in config.ALLOWED_SCOPES
    assert CONTACTS not in config.READONLY_SCOPES
    assert cli._readonly_scopes(None) == [READONLY, EMAIL_SCOPE]
    assert cli._readonly_scopes(None, contacts=True) == [READONLY, EMAIL_SCOPE, CONTACTS]
    with pytest.raises(ConfigError):  # contacts only arrives through --contacts
        cli._readonly_scopes(f"{READONLY},{CONTACTS}")
    assert cli._readonly_scopes(f"{READONLY},{CONTACTS}", allow_contacts=True) == [
        READONLY,
        CONTACTS,
    ]


def _fake_email(address):
    async def fake(_token):
        return address

    return fake


def test_auth_add_reauth_contacts_requests_and_stores_contacts_scope(home, monkeypatch):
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
        "--contacts", "--browser", "edge",
    ]) == 0
    assert requested["scopes"] == [READONLY, EMAIL_SCOPE, CONTACTS]
    assert AccountStore().get("work").scopes == [READONLY, EMAIL_SCOPE, CONTACTS]


def test_auth_add_contacts_fails_if_google_withholds_it(home, monkeypatch, capsys):
    store = AccountStore()
    store.add(make_account("work"))

    def authorize(client_id, client_secret, scopes, **kwargs):
        # Google grants Gmail only, not contacts.
        return TokenResponse("at", 0, "rt-new", scope=f"{READONLY} {EMAIL_SCOPE} openid")

    monkeypatch.setattr(cli, "run_installed_app_flow", authorize)
    monkeypatch.setattr(cli, "_profile_email", _fake_email("work@example.com"))
    assert cli.main([
        "auth", "add", "--alias", "work", "--email", "work@example.com", "--reauth",
        "--contacts", "--browser", "edge",
    ]) == 2
    assert "Contacts access" in capsys.readouterr().err
    assert AccountStore().get("work").scopes == list(config.READONLY_SCOPES)
