"""End-to-end MCP stdio check: the server really speaks the protocol.

Unit tests exercise the tool functions directly; this one launches the module the
way an MCP client does and completes a handshake, so a regression in wiring
(transport, registration, JSON serialization) fails here rather than in a client.

The client half must behave like a real client and keep stdin open until every
answer is in: closing it early lets the server start shutting down while a
request is still being served, which drops the reply and makes this file flaky
under load rather than testing anything.
"""

from __future__ import annotations

import json
import subprocess
import sys
import threading
import time

import pytest

TIMEOUT = 90.0

EXPECTED_TOOLS = {
    "drive_accounts",
    "drive_search",
    "drive_get",
    "drive_read",
    "drive_download",
    "drive_list",
    "drive_shared_drives",
    # write tier (opt in per account)
    "drive_upload",
    "drive_replace",
    "drive_doc_replace_text",
}

INITIALIZE = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": {"name": "smoke", "version": "1"},
    },
}
INITIALIZED = {"jsonrpc": "2.0", "method": "notifications/initialized"}


def _drain(stream, sink: list[str]) -> threading.Thread:
    """Consume a pipe on a thread so the child can never block on a full buffer."""

    def pump():
        for line in stream:
            sink.append(line)

    thread = threading.Thread(target=pump, daemon=True)
    thread.start()
    return thread


def _rpc(messages: list[dict], expect_ids: set[int]) -> dict[int, dict]:
    """Talk to `python -m multidrive serve` and return responses keyed by id.

    Waits for every id in `expect_ids` before closing stdin, so a slow reply is
    awaited rather than raced against interpreter shutdown.
    """
    proc = subprocess.Popen(
        [sys.executable, "-m", "multidrive", "serve"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    out: list[str] = []
    err: list[str] = []
    _drain(proc.stdout, out)
    _drain(proc.stderr, err)

    def parsed() -> dict[int, dict]:
        found = {}
        for line in list(out):
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            if "id" in message:
                found[message["id"]] = message
        return found

    try:
        for message in messages:
            proc.stdin.write(json.dumps(message) + "\n")
            proc.stdin.flush()

        deadline = time.monotonic() + TIMEOUT
        while True:
            responses = parsed()
            if expect_ids <= responses.keys():
                return responses
            if proc.poll() is not None:
                pytest.fail(
                    f"server exited early (code {proc.returncode}) with "
                    f"{sorted(responses)} of {sorted(expect_ids)}.\n"
                    f"stderr:\n{''.join(err)[-2000:]}"
                )
            if time.monotonic() > deadline:
                pytest.fail(
                    f"timed out after {TIMEOUT}s holding {sorted(responses)} of "
                    f"{sorted(expect_ids)}.\nstderr:\n{''.join(err)[-2000:]}"
                )
            time.sleep(0.02)
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=15)


def test_server_completes_a_handshake_and_lists_its_tools(tmp_path, monkeypatch):
    monkeypatch.setenv("MULTIDRIVE_HOME", str(tmp_path / "state"))

    responses = _rpc(
        [INITIALIZE, INITIALIZED, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}],
        expect_ids={1, 2},
    )

    assert responses[1]["result"]["serverInfo"]["name"] == "multidrive"

    tools = responses[2]["result"]["tools"]
    assert {t["name"] for t in tools} == EXPECTED_TOOLS
    assert all(t.get("description") for t in tools)

    search = next(t for t in tools if t["name"] == "drive_search")
    assert "accounts" in search["inputSchema"]["properties"]
    assert "cursor" in search["inputSchema"]["properties"]


def test_tool_call_returns_a_structured_result_with_no_accounts(tmp_path, monkeypatch):
    """A fresh install must answer cleanly rather than erroring on an empty store."""
    monkeypatch.setenv("MULTIDRIVE_HOME", str(tmp_path / "state"))

    responses = _rpc(
        [
            INITIALIZE,
            INITIALIZED,
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "drive_search", "arguments": {"query": "anything"}},
            },
        ],
        expect_ids={1, 2},
    )

    result = json.loads(responses[2]["result"]["content"][0]["text"])
    assert result == {
        "count": 0,
        "accounts": [],
        "q": "fullText contains 'anything' and trashed = false",
        "results": [],
    }
