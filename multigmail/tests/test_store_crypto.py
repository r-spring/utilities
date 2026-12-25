import json

import pytest
from cryptography.fernet import Fernet

from conftest import assert_private_file, make_account
from multigmail import config
from multigmail.crypto import SecretFile, load_key
from multigmail.errors import AccountExists, AccountNotFound, ConfigError
from multigmail.store import AccountStore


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


def test_second_alias_on_a_connected_address_is_refused(store):
    """Authorizing the same mailbox twice is a user error, not a second account.

    The Google chooser can be click-through: the operator meant to pick their
    other inbox and picked the first one again. Storing both would double every
    search result, so the clash is refused and names the existing alias.
    """
    store.add(make_account("work"))
    duplicate = make_account("personal")
    duplicate.email = "work@example.com"

    with pytest.raises(AccountExists, match="already connected as 'work'"):
        store.add(duplicate)
    assert [a.alias for a in store.list()] == ["work"]

    # Case is not identity: Gmail treats the local part case-insensitively.
    shouty = make_account("shouty")
    shouty.email = "WORK@example.com"
    with pytest.raises(AccountExists):
        store.add(shouty)

    # Re-authorizing the mailbox under its own alias still works.
    store.add(make_account("work"), overwrite=True)
    # And a genuinely different mailbox is unaffected.
    assert store.add(make_account("personal")).alias == "personal"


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
    monkeypatch.setenv("MULTIGMAIL_MASTER_KEY", Fernet.generate_key().decode())
    with pytest.raises(ConfigError, match="cannot decrypt"):
        AccountStore().list()
    assert config.store_path().exists()


def test_master_key_env_overrides_key_file(home, monkeypatch):
    key = Fernet.generate_key().decode()
    monkeypatch.setenv("MULTIGMAIL_MASTER_KEY", key)
    assert load_key().decode() == key
    assert not config.key_path().exists()


def test_passphrase_derivation_is_stable(home, monkeypatch):
    monkeypatch.setenv("MULTIGMAIL_PASSPHRASE", "correct horse battery staple")
    first = load_key()
    assert load_key() == first  # salt persisted, so the key survives restarts


def test_bad_master_key_is_rejected_with_guidance(home, monkeypatch):
    monkeypatch.setenv("MULTIGMAIL_MASTER_KEY", "not-a-key")
    with pytest.raises(ConfigError, match="multigmail keygen"):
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


def test_reauth_cannot_repoint_an_alias_at_another_connected_mailbox(store):
    store.add(make_account("work"))
    store.add(make_account("personal"))
    hijack = make_account("work")
    hijack.email = "personal@example.com"

    with pytest.raises(AccountExists, match="already connected as 'personal'"):
        store.add(hijack, overwrite=True)
    assert store.get("work").email == "work@example.com"


def test_batch_add_is_all_or_nothing(store):
    store.add(make_account("work"))
    clash = make_account("other")
    clash.email = "work@example.com"

    with pytest.raises(AccountExists):
        store.add_many([make_account("a"), make_account("b"), clash])
    assert store.aliases() == ["work"]

    with pytest.raises(AccountExists, match="twice in this batch"):
        store.add_many([make_account("c"), make_account("c")])
    assert store.aliases() == ["work"]


def test_concurrent_writers_do_not_lose_each_others_accounts(home):
    """Two processes over one store: each mutation re-reads under the lock."""
    server_view = AccountStore()
    terminal_view = AccountStore()
    server_view.add(make_account("work"))
    assert server_view.aliases() == ["work"]  # server has the store loaded

    terminal_view.add(make_account("personal"))  # `auth add` in a terminal
    server_view.update("work", last_refresh_at=1.0)  # server records a refresh

    assert AccountStore().aliases() == ["personal", "work"]


def test_parallel_writes_never_install_a_partial_file(home):
    import threading

    path = home / "state" / "blob.enc"
    secret = SecretFile(path, Fernet.generate_key())
    errors: list[Exception] = []

    def writer(n: int) -> None:
        try:
            for i in range(25):
                secret.write({"writer": n, "i": i, "pad": "x" * 4096})
                secret.read()
        except Exception as exc:  # pragma: no cover - the failure being tested
            errors.append(exc)

    threads = [threading.Thread(target=writer, args=(n,)) for n in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert secret.read()["i"] == 24
    assert not list(path.parent.glob("*.tmp")), "temp files must not be left behind"
