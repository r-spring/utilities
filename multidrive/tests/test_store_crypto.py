import json

import pytest
from cryptography.fernet import Fernet

from conftest import assert_private_file, make_account
from multidrive import config
from multidrive.crypto import SecretFile, load_key
from multidrive.errors import AccountExists, AccountNotFound, ConfigError
from multidrive.store import AccountStore


def test_store_roundtrip_is_encrypted_on_disk(store, home):
    store.add(make_account("work"))
    raw = config.store_path().read_bytes()
    assert b"rt-work" not in raw, "refresh token must never hit disk in cleartext"

    fresh = AccountStore()
    assert fresh.get("work").refresh_token == "rt-work"
    assert_private_file(config.store_path())
    assert_private_file(config.key_path())


def test_public_view_redacts_secrets(store):
    account = store.add(make_account("work"))
    public = json.dumps(account.public())
    assert "rt-work" not in public and "csecret" not in public


def test_duplicate_alias_needs_overwrite(store):
    store.add(make_account("work"))
    with pytest.raises(AccountExists):
        store.add(make_account("work"))
    store.add(make_account("work"), overwrite=True)


def test_resolve_defaults_to_every_enabled_account(store):
    store.add(make_account("a"))
    store.add(make_account("b"))
    store.add(make_account("c"))
    store.update("c", disabled=True)

    assert [a.alias for a in store.resolve(None)] == ["a", "b"]
    assert [a.alias for a in store.resolve(["b"])] == ["b"]
    # An email address works wherever an alias does.
    assert [a.alias for a in store.resolve(["a@example.com"])] == ["a"]
    with pytest.raises(AccountNotFound):
        store.resolve(["nope"])


def test_wrong_key_reports_clearly_without_destroying_data(store, home, monkeypatch):
    store.add(make_account("work"))
    monkeypatch.setenv("MULTIDRIVE_MASTER_KEY", Fernet.generate_key().decode())
    with pytest.raises(ConfigError, match="cannot decrypt"):
        AccountStore().list()
    assert config.store_path().exists()


def test_master_key_env_overrides_key_file(home, monkeypatch):
    key = Fernet.generate_key().decode()
    monkeypatch.setenv("MULTIDRIVE_MASTER_KEY", key)
    assert load_key().decode() == key
    assert not config.key_path().exists()


def test_passphrase_derivation_is_stable(home, monkeypatch):
    monkeypatch.setenv("MULTIDRIVE_PASSPHRASE", "correct horse battery staple")
    first = load_key()
    assert load_key() == first  # salt persisted, so the key survives restarts


def test_bad_master_key_is_rejected_with_guidance(home, monkeypatch):
    monkeypatch.setenv("MULTIDRIVE_MASTER_KEY", "not-a-key")
    with pytest.raises(ConfigError, match="Fernet key"):
        load_key()


def test_secret_file_missing_returns_default(home):
    assert SecretFile(config.home() / "absent.enc").read({"a": 1}) == {"a": 1}


def test_store_picks_up_accounts_added_by_another_process(store, home):
    """A running server must see a mailbox connected from a separate terminal."""
    store.add(make_account("work"))
    assert store.aliases() == ["work"]

    other_process = AccountStore()
    other_process.add(make_account("personal"))

    assert store.aliases() == ["work", "personal"] or set(store.aliases()) == {"work", "personal"}


def test_local_edits_win_over_a_concurrent_writer(store):
    store.add(make_account("work"))
    AccountStore().add(make_account("personal"))  # bumps the file mtime
    store.update("work", note="kept")
    assert AccountStore().get("work").note == "kept"
    assert AccountStore().get("personal").alias == "personal"
