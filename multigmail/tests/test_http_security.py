"""The shared HTTP server accepts loopback Host headers only and refuses browser requests."""

import pytest
from mcp.server.transport_security import TransportSecurityMiddleware

from multigmail.server import HTTP_HOST, http_security, serve_http


def test_binds_loopback_only():
    assert HTTP_HOST == "127.0.0.1"


@pytest.mark.parametrize("host,ok", [
    ("127.0.0.1:8766", True),
    ("localhost:8766", True),
    ("127.0.0.1:9999", False),        # another port
    ("evil.example:8766", False),     # DNS rebinding
    ("192.168.1.109:8766", False),    # LAN address
    ("100.64.0.5:8766", False),       # tailnet address
    (None, False),
])
def test_host_allow_list(host, ok):
    mw = TransportSecurityMiddleware(http_security(8766))
    assert mw._validate_host(host) is ok


@pytest.mark.parametrize("origin,ok", [
    (None, True),                          # MCP clients send no Origin
    ("http://127.0.0.1:8766", False),      # any browser page is refused
    ("https://evil.example", False),
    ("null", False),
])
def test_browser_origins_refused(origin, ok):
    mw = TransportSecurityMiddleware(http_security(8766))
    assert mw._validate_origin(origin) is ok


def test_protection_enabled():
    assert http_security(8766).enable_dns_rebinding_protection is True


@pytest.mark.parametrize("port", [0, -1, 70000])
def test_bad_port_rejected(port):
    with pytest.raises(ValueError):
        serve_http(port)
