"""The shared HTTP server keeps listening after a dropped connection, and logs in one line."""

import asyncio
import logging
import sys

from multidrive import config, server


def test_http_runs_on_a_selector_loop(monkeypatch):
    seen = {}

    async def fake(**kwargs):
        seen.update(kwargs, loop=asyncio.get_running_loop())

    monkeypatch.setattr(server.mcp, "run_streamable_http_async", fake)
    server._run_http(8999)
    # The proactor loop stops listening for good after WinError 64.
    assert isinstance(seen["loop"], asyncio.SelectorEventLoop)
    assert (seen["host"], seen["port"]) == ("127.0.0.1", 8999)
    assert seen["transport_security"].enable_dns_rebinding_protection is True


def test_log_without_a_console(monkeypatch, tmp_path):
    root, httpx_log = logging.getLogger(), logging.getLogger("httpx")
    monkeypatch.setattr(config, "home", lambda: tmp_path)
    monkeypatch.setattr(sys, "stdout", None)
    monkeypatch.setattr(sys, "stderr", None)
    handler = logging.StreamHandler()  # made while stderr is None, as at import
    monkeypatch.setattr(root, "handlers", [handler])
    level = httpx_log.level
    try:
        server._console_or_log()
        logging.getLogger("x").warning("one line")
        httpx_log.info("HTTP Request: GET https://example.invalid/?q=private")
    finally:
        httpx_log.setLevel(level)
        sys.stderr._file.close()
    assert (tmp_path / "serve-http.log").read_text("utf-8") == "one line\n"


def test_log_is_capped(tmp_path):
    path = tmp_path / "s.log"
    path.write_text("old" * 10, "utf-8")
    log = server._CappedLog(path, limit=20)
    log.write("a" * 21)
    log.write("b")
    log._file.close()
    assert path.read_text("utf-8") == "b"
    assert (tmp_path / "s.log.1").read_text("utf-8") == "a" * 21