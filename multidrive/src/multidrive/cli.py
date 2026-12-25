"""Command line surface: connect Drive accounts once, then serve them.

Every account is read only unless its holder adds it with `--write`, which asks
Google for the full Drive scope in the browser. Nothing else turns writing on.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
from pathlib import Path

import httpx

from . import config
from .aggregator import MultiDrive
from .client_config import (
    client_summary,
    configure_client,
    configured_client,
    import_multigmail_client,
)
from .credentials import CredentialManager
from .cursors import CursorStore
from .drive import _guard
from .errors import AccountExists, AuthError, ConfigError, MultiDriveError
from .http import HttpClient, classify, install_guard
from .oauth import (
    delegated_access_token,
    load_client_secrets,
    load_service_account,
    revoke,
    run_installed_app_flow,
)
from .scopes import can_write, validate_scopes
from .store import DELEGATED, OAUTH, Account, AccountStore

ALIAS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@+-]*$")


def _check_alias(alias: str) -> str:
    if not ALIAS_RE.match(alias):
        raise ConfigError(
            f"invalid alias {alias!r}: use letters, digits and . _ @ + - (no ':')"
        )
    return alias


def _emit(data, as_json: bool) -> None:
    if as_json:
        print(json.dumps(data, separators=(",", ":"), default=str))
    else:
        print(json.dumps(data, indent=2, default=str))


async def _profile_email(access_token: str) -> str:
    """Identity check through Drive itself (drive.readonly can read `about.user`)."""
    url = f"{config.DRIVE_API}/about"
    _guard("GET", url)
    async with httpx.AsyncClient(timeout=30.0) as client:
        install_guard(client)
        resp = await client.get(
            url,
            params={"fields": "user(emailAddress)"},
            headers={"Authorization": f"Bearer {access_token}"},
        )
        if resp.is_error:
            try:
                payload = resp.json()
            except ValueError:
                payload = {}
            error = classify(resp.status_code, payload if isinstance(payload, dict) else {})
            raise AuthError(
                f"Drive identity check failed ({resp.status_code}): {error}. No account saved."
            )
        return ((resp.json().get("user") or {}).get("emailAddress")) or ""


async def _with_runtime(fn):
    store = AccountStore()
    async with HttpClient() as http:
        creds = CredentialManager(store, http)
        multi = MultiDrive(store, creds, http, CursorStore())
        return await fn(multi)


# --------------------------------------------------------------------------- #
# auth
# --------------------------------------------------------------------------- #

def cmd_auth_configure(args) -> int:
    if args.import_multigmail is not None:
        info = import_multigmail_client(args.import_multigmail or None)
        print(
            "Imported multigmail's OAuth client into multidrive's encrypted store "
            f"(Google Cloud project number {info['project_number'] or 'unknown'}, audience "
            f"{info['audience']}). The client secret was not displayed. That project must "
            "have the Google Drive API enabled. Existing accounts unchanged."
        )
        return 0
    if not args.audience:
        raise ConfigError("--audience external|internal is required with --client-secrets")
    client_id, client_secret = load_client_secrets(args.client_secrets)
    configure_client(client_id, client_secret, args.audience, args.domain)
    print(
        f"Saved encrypted default OAuth client ({args.audience}). Existing accounts unchanged.\n"
        "Enable the Google Drive API in that client's Google Cloud project. For "
        "External/Testing apps, add each intended address to Google's Test users."
    )
    return 0


def cmd_auth_add(args) -> int:
    store = AccountStore()
    # --write is the only way an account reaches the write tier: the account holder
    # asks for it here and approves the full Drive scope in the browser.
    write = bool(getattr(args, "write", False))
    scopes = list(config.WRITE_SCOPES if write else config.SCOPES)
    if args.alias:
        _check_alias(args.alias)
    existing = next((a for a in store.list() if a.alias == args.alias), None)
    if existing and not args.reauth:
        raise AccountExists(f"alias {args.alias!r} already exists; use --reauth")
    expected_email = args.email or (existing.email if existing else None)
    if existing and args.email and args.email.casefold() != existing.email.casefold():
        raise ConfigError("Reauthorization must keep the existing account; use a new alias")
    if args.client_secrets:
        client_id, client_secret = load_client_secrets(args.client_secrets)
    elif args.client_account:
        source = store.get(args.client_account)
        if source.auth_type != OAUTH or not source.client_id or not source.client_secret:
            raise ConfigError("Selected account does not have an installed-app OAuth client")
        client_id, client_secret = source.client_id, source.client_secret
        print(f"Using explicitly selected client from {source.alias!r}")
    elif existing and existing.auth_type == OAUTH and existing.client_id:
        client_id, client_secret = existing.client_id, existing.client_secret
    else:
        client_id, client_secret = configured_client(expected_email)
        print("Using the configured OAuth client")

    token = run_installed_app_flow(
        client_id,
        client_secret,
        scopes,
        open_browser=not args.no_browser,
        port=args.port,
        login_hint=expected_email,
        browser=args.browser,
    )
    if token.scope:
        # Google may echo openid/email/profile; they grant no Drive access and are
        # dropped. Anything wider than the requested tier is refused before saving.
        try:
            scopes = validate_scopes(token.scope, allow_write=write)
        except ConfigError as exc:
            raise ConfigError(f"{exc}; Google granted: {token.scope}. No account saved.") from None
    if write and not can_write(scopes):
        raise AuthError(
            "Google did not grant Drive write access (the permission was not approved on "
            "the consent screen). No account saved or replaced."
        )
    email = asyncio.run(_profile_email(token.access_token)).strip()
    if not email or "@" not in email:
        raise AuthError("Google did not return a valid account address; no account saved")
    if expected_email and email.casefold() != expected_email.strip().casefold():
        raise AuthError(
            f"Google authorized {email}, but {expected_email} was requested. "
            "No account saved or replaced. Choose the requested account and retry."
        )
    if not token.refresh_token:
        raise AuthError("Google returned no refresh token; no account saved")
    alias = _check_alias(args.alias or email.split("@")[0])
    if any(a.email.casefold() == email.casefold() and a.alias != alias for a in store.list()):
        raise AccountExists(f"{email} is already connected under another alias")

    store.add(
        Account(
            alias=alias,
            email=email,
            auth_type=OAUTH,
            scopes=scopes,
            client_id=client_id,
            client_secret=client_secret,
            refresh_token=token.refresh_token,
            note=args.note,
        ),
        overwrite=args.reauth,
        allow_write=write,
    )
    tier = "drive: read and WRITE" if write else "drive.readonly"
    print(f"Verified and connected {email} as {alias!r} ({tier}). "
          "Other accounts are unchanged.")
    if write:
        print("Write tools now work for this account. Restart any open session that "
              "uses multidrive so it loads the new grant.")
    return 0


def cmd_auth_delegate(args) -> int:
    """Attach a Workspace user's Drive via domain-wide delegation (no user login)."""
    store = AccountStore()
    subject = args.subject.strip()
    if "@" not in subject:
        raise ConfigError(f"--subject must be an email address, got {subject!r}")
    alias = _check_alias(args.alias or subject.split("@")[0])
    existing = next((a for a in store.list() if a.alias == alias), None)
    if existing and not args.reauth:
        raise AccountExists(f"alias {alias!r} already exists; use --reauth")
    if existing and existing.auth_type == OAUTH:
        raise AccountExists(f"alias {alias!r} is an OAuth account; pick another alias")
    sa_path = str(Path(args.service_account).expanduser().resolve())
    info = load_service_account(sa_path)
    scopes = list(config.SCOPES)

    async def mint():
        async with httpx.AsyncClient(timeout=30.0) as client:
            install_guard(client)
            return await delegated_access_token(client, info, scopes, subject)

    token = asyncio.run(mint())
    email = asyncio.run(_profile_email(token.access_token)).strip()
    if email.casefold() != subject.casefold():
        raise AuthError(f"Drive reports {email!r}, expected {subject!r}; no account saved")
    if any(a.email.casefold() == email.casefold() and a.alias != alias for a in store.list()):
        raise AccountExists(f"{email} is already connected under another alias")
    store.add(
        Account(
            alias=alias,
            email=email,
            auth_type=DELEGATED,
            scopes=scopes,
            service_account_file=sa_path,
            subject=subject,
            note=args.note,
        ),
        overwrite=args.reauth,
    )
    print(f"Verified and connected {email} as {alias!r} via delegation (drive.readonly).")
    return 0


def cmd_auth_show(args) -> int:
    store = AccountStore()
    data = {
        "home": str(config.home()),
        "client": client_summary(),
        "accounts": [a.public() for a in store.list()],
    }
    if args.json:
        _emit(data, True)
        return 0
    client = data["client"]
    if client["configured"]:
        print(f"OAuth client: project number {client['project_number']}, "
              f"audience {client['audience']}, source {client['source']}")
    else:
        print("OAuth client: not configured (multidrive auth configure --import-multigmail)")
    print(f"State: {data['home']}")
    rows = data["accounts"]
    if not rows:
        print("No accounts connected; run: multidrive auth add --alias NAME --email ADDRESS")
        return 0
    width = max(len(r["alias"]) for r in rows)
    for row in rows:
        flags = ["WRITE" if row.get("write") else "read-only"]
        if row["needs_reauth"]:
            flags.append("NEEDS-REAUTH")
        if row["disabled"]:
            flags.append("disabled")
        print(f"{row['alias']:<{width}}  {row['email']:<34} {' '.join(flags)}")
    return 0


def cmd_auth_remove(args) -> int:
    store = AccountStore()
    account = store.get(args.alias)
    if args.revoke and account.refresh_token:

        async def do_revoke():
            async with httpx.AsyncClient(timeout=30.0) as client:
                install_guard(client)
                return await revoke(client, account.refresh_token)

        print("revoked at Google" if asyncio.run(do_revoke()) else "revoke call failed")
    store.remove(args.alias)
    print(f"removed {args.alias!r}")
    return 0


def cmd_status(args) -> int:
    async def run(multi: MultiDrive):
        return await multi.status(accounts=args.accounts or None, probe=True)

    result = asyncio.run(_with_runtime(run))
    _emit(result, args.json)
    return 0 if result["healthy"] == result["count"] else 1


def cmd_serve(args) -> int:
    from .server import main as serve_main
    from .server import serve_http

    if args.http:
        serve_http(port=args.port)
    else:
        serve_main()
    return 0


# --------------------------------------------------------------------------- #

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="multidrive",
        description=(
            "Read and search many Google Drive accounts through one connector. Accounts "
            "are read only unless their holder adds them with --write."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    auth = sub.add_parser("auth", help="connect and manage accounts").add_subparsers(
        dest="auth_command", required=True
    )

    setup = auth.add_parser("configure", help="set the default Desktop OAuth client")
    source = setup.add_mutually_exclusive_group(required=True)
    source.add_argument("--client-secrets", help="Desktop app OAuth client JSON")
    source.add_argument(
        "--import-multigmail",
        nargs="?",
        const="",
        metavar="MULTIGMAIL_HOME",
        help="copy multigmail's configured client (default: MULTIGMAIL_HOME or "
        "~/.config/multigmail)",
    )
    setup.add_argument("--audience", choices=["external", "internal"])
    setup.add_argument("--domain", help="Workspace domain for an internal client")
    setup.set_defaults(func=cmd_auth_configure)

    add = auth.add_parser(
        "add", help="authorize and verify one Google account (read only unless --write)"
    )
    add.add_argument("--alias", help="short name used by the tools")
    add.add_argument(
        "--write",
        action="store_true",
        help="also let the write tools change this account's Drive: asks Google for the "
        "full Drive scope instead of drive.readonly. Use with --reauth on a connected "
        "alias. Re-run without --write to go back to read only.",
    )
    add.add_argument("--email", help="expected address; prefills the Google account chooser")
    add.add_argument("--client-secrets", help="OAuth client JSON for this login only")
    add.add_argument("--client-account", help="explicitly reuse this account's OAuth client")
    add.add_argument("--browser", choices=["edge", "default"],
                     default=config.DEFAULT_BROWSER,
                     help="default: Edge on Windows, the system browser elsewhere")
    add.add_argument("--port", type=int, default=0, help="loopback port (0 = ephemeral)")
    add.add_argument(
        "--no-browser", action="store_true", help="print the URL and wait for the redirect"
    )
    add.add_argument("--reauth", action="store_true", help="replace an existing alias")
    add.add_argument("--note")
    add.set_defaults(func=cmd_auth_add)

    dele = auth.add_parser(
        "delegate",
        help="attach a Workspace user via domain-wide delegation (no login; always read only)",
    )
    dele.add_argument("--service-account", required=True, help="service account key JSON")
    dele.add_argument("--subject", required=True, help="Workspace user to read as")
    dele.add_argument("--alias")
    dele.add_argument("--reauth", action="store_true", help="replace an existing alias")
    dele.add_argument("--note")
    dele.set_defaults(func=cmd_auth_delegate)

    show = auth.add_parser("show", help="show the OAuth client (no secrets) and accounts")
    show.add_argument("--json", action="store_true")
    show.set_defaults(func=cmd_auth_show)

    rm = auth.add_parser("remove", help="forget an account")
    rm.add_argument("alias")
    rm.add_argument(
        "--revoke",
        action="store_true",
        help="also revoke the grant at Google. CAUTION: when the OAuth client is shared "
        "with multigmail this may also end multigmail's access for that account",
    )
    rm.set_defaults(func=cmd_auth_remove)

    status = sub.add_parser("status", help="mint a token for each account and call Drive")
    status.add_argument("accounts", nargs="*")
    status.add_argument("--json", action="store_true")
    status.set_defaults(func=cmd_status)

    serve = sub.add_parser(
        "serve", help="run the MCP server on stdio (or --http for one shared server)"
    )
    serve.add_argument(
        "--http",
        action="store_true",
        help="serve streamable HTTP on 127.0.0.1 only, for every client on this machine",
    )
    serve.add_argument(
        "--port", type=int, default=8767, help="loopback port for --http (default 8767)"
    )
    serve.set_defaults(func=cmd_serve)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except MultiDriveError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
