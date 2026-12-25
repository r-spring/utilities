import time

import pytest

from multidrive.cursors import CursorStore
from multidrive.errors import CursorExpired


def test_put_take_is_single_use():
    store = CursorStore()
    token = store.put({"state": 1})
    assert store.take(token) == {"state": 1}
    with pytest.raises(CursorExpired):
        store.take(token)


def test_unknown_token_reports_clearly():
    with pytest.raises(CursorExpired, match="re-run the search"):
        CursorStore().take("never-issued")


def test_entries_expire_after_the_ttl():
    store = CursorStore(ttl=0)
    token = store.put({"state": 1})
    time.sleep(0.01)
    with pytest.raises(CursorExpired):
        store.take(token)


def test_oldest_entries_are_evicted_under_pressure():
    store = CursorStore(max_entries=3)
    tokens = []
    for i in range(5):
        tokens.append(store.put(i))
        time.sleep(0.001)
    with pytest.raises(CursorExpired):
        store.take(tokens[0])
    assert store.take(tokens[-1]) == 4


def test_tokens_are_unguessable():
    store = CursorStore()
    tokens = {store.put(i) for i in range(50)}
    assert len(tokens) == 50
    assert all(len(t) >= 16 for t in tokens)
