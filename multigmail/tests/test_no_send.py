"""Guard: the package's only path to a Gmail send endpoint is drafts.send.

gmail.compose technically allows messages.send and drafts.send. The connector
exposes only drafts.send (send a saved draft), behind GmailClient._guard(send=True)
and the per-account `send_enabled` switch; this file keeps any other send path out.
"""

from __future__ import annotations

from pathlib import Path

import pytest

import multigmail
from multigmail.errors import ForbiddenOperation
from multigmail.gmail import _guard

PACKAGE = Path(multigmail.__file__).parent
FORBIDDEN = ("/send", "messages/send", "drafts/send", "smtplib")


# The two lines in gmail.py that name drafts.send: the guard constant and the call.
ALLOWED_SEND_LINES = {
    '_SEND_DRAFT = "POST /drafts/send"',
    'return await self._call("POST", "/drafts/send", send=True, json={"id": draft_id})',
}


def test_package_source_names_no_send_endpoint_but_drafts_send():
    sources = sorted(PACKAGE.rglob("*.py"))
    assert sources, "package sources not found"
    hits = []
    allowed_seen = set()
    for path in sources:
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if not any(needle in line.lower() for needle in FORBIDDEN):
                continue
            if path.name == "gmail.py" and line.strip() in ALLOWED_SEND_LINES:
                allowed_seen.add(line.strip())
                continue
            hits.append(f"{path.relative_to(PACKAGE)}:{lineno}: {line.strip()}")
    assert not hits, "send surface found:\n" + "\n".join(hits)
    # If these vanish the allow-list is stale; fail rather than silently pass.
    assert allowed_seen == ALLOWED_SEND_LINES


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/messages/" + "send"),
        ("POST", "/drafts/" + "send"),
        ("POST", "/drafts/abc/" + "send"),
        ("GET", "/messages/x/" + "send"),
        ("POST", "/messages"),
        ("POST", "/messages/m1/modify"),
        ("POST", "/messages/m1/trash"),
        ("DELETE", "/messages/m1"),
        ("DELETE", "/drafts/r1"),
        ("PUT", "/drafts/r1/extra"),
        ("POST", "/settings/filters"),
        ("POST", "/labels"),
    ],
)
def test_client_guard_refuses_everything_but_reads_and_draft_saves(method, path):
    with pytest.raises(ForbiddenOperation):
        _guard(method, path)


@pytest.mark.parametrize(
    ("method", "path"),
    [("GET", "/messages/m1"), ("GET", "/drafts"), ("POST", "/drafts"), ("PUT", "/drafts/r1")],
)
def test_client_guard_allows_reads_and_draft_saves(method, path):
    _guard(method, path)


def test_send_guard_allows_exactly_drafts_send():
    _guard("POST", "/drafts/send", send=True)


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/messages/" + "send"),
        ("POST", "/drafts/abc/" + "send"),
        ("GET", "/drafts/" + "send"),
        ("PUT", "/drafts/" + "send"),
        ("POST", "/messages/m1/trash"),
        ("DELETE", "/drafts/r1"),
        ("POST", "/labels"),
    ],
)
def test_send_guard_still_refuses_everything_else(method, path):
    with pytest.raises(ForbiddenOperation):
        _guard(method, path, send=True)


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/labels"),
        ("POST", "/messages/m1/modify"),
        ("POST", "/threads/t1/modify"),
        ("POST", "/messages/batchModify"),
        ("POST", "/settings/filters"),
        ("DELETE", "/settings/filters/f1"),
    ],
)
def test_manage_guard_allows_only_label_and_filter_writes(method, path):
    _guard(method, path, manage=True)


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/messages/" + "send"),
        ("POST", "/messages/m1/trash"),
        ("POST", "/threads/t1/trash"),
        ("DELETE", "/messages/m1"),
        ("DELETE", "/threads/t1"),
        ("POST", "/messages/batchDelete"),
        ("DELETE", "/labels/Label_1"),
        ("POST", "/settings/forwardingAddresses"),
        ("PUT", "/settings/autoForwarding"),
        ("POST", "/messages/../settings/filters/x/modify"),
    ],
)
def test_manage_guard_still_refuses_send_trash_delete_forward(method, path):
    with pytest.raises(ForbiddenOperation):
        _guard(method, path, manage=True)
