"""Command line surface: connect accounts once, then query them forever."""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
from pathlib import Path

import httpx

from . import config
from .aggregator import MultiGmail
from .client_config import configure_client, configured_client
from .credentials import CredentialManager, purge_cached_token
from .crypto import load_key, write_private
from .cursors import CursorStore
from .errors import AccountExists, AuthError, ConfigError, MultiGmailError
from .gmail import GmailClient
from .http import HttpClient
from .oauth import (
    load_client_secrets,
    load_service_account,
    revoke,
    run_installed_app_flow,
)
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


class _FixedToken:
    """Credential source for a grant that is not stored yet (mid `auth add`)."""

    def __init__(self, token: str):
        self.token = token

    async def access_token(self, _alias: str, force: bool = False, rejected: str | None = None):
        return self.token


async def _profile_email(access_token: str) -> str:
    # Through GmailClient + HttpClient so a transient 5xx/429 right after consent
    # is retried instead of discarding the grant the user just gave.
    async with HttpClient() as http:
        profile = await GmailClient("(new)", _FixedToken(access_token), http).profile()
    return profile.get("emailAddress", "") or ""


async def _with_runtime(fn):
    store = AccountStore()
    async with HttpClient() as http:
        creds = CredentialManager(store, http)
        multi = MultiGmail(store, creds, http, CursorStore())
        return await fn(multi)


# --------------------------------------------------------------------------- #
# auth
# --------------------------------------------------------------------------- #

def cmd_auth_configure(args) -> int:
    client_id, client_secret = load_client_secrets(args.client_secrets)
    configure_client(client_id, client_secret, args.audience, args.domain)
    print(
        f"Saved encrypted default OAuth client ({args.audience}). Existing accounts unchanged.\n"
        "Audience is your declared Google Cloud setting, not verified by this command. "
        "For External/Testing, add each intended address to Google's Test users."
    )
    return 0


_MANAGE_ONLY = frozenset({config.MODIFY_SCOPE, config.SETTINGS_BASIC_SCOPE})
_CONTACTS_ONLY = frozenset(config.CONTACTS_SCOPES)


def _readonly_scopes(
    raw: str | None,
    drafts: bool = False,
    manage: bool = False,
    allow_manage: bool = False,
    contacts: bool = False,
    allow_contacts: bool = False,
) -> list[str]:
    """Validate requested/granted scopes: gmail.readonly required, compose optional.

    gmail.compose is accepted for drafts; gmail.modify + gmail.settings.basic only with
    `manage` (the --manage flag, which also adds them) or `allow_manage` (validating
    what Google granted). contacts.readonly is the same kind of opt-in: only with
    `contacts` (--contacts) or `allow_contacts` (validating a grant). The no-send,
    no-delete and read-only rules are enforced in code, since Google has no
    drafts-only, label-only or read-only-Gmail-compose scope.
    """
    scopes = [s.strip() for s in raw.split(",") if s.strip()] if raw else list(
        config.READONLY_SCOPES
    )
    extra = config.MANAGE_SCOPES if manage else (config.COMPOSE_SCOPE,) if drafts else ()
    scopes += [s for s in extra if s not in scopes]
    if contacts:
        scopes += [s for s in config.CONTACTS_SCOPES if s not in scopes]
    if (
        not scopes
        or not set(scopes) <= config.ALLOWED_SCOPES
        or (not (manage or allow_manage) and _MANAGE_ONLY & set(scopes))
        or (not (contacts or allow_contacts) and _CONTACTS_ONLY & set(scopes))
    ):
        raise ConfigError(
            "Only Gmail read-only, userinfo.email, gmail.compose (drafts only), with "
            "--manage gmail.modify + gmail.settings.basic, and with --contacts "
            "contacts.readonly scopes are supported"
        )
    if config.GMAIL_READONLY_SCOPE not in scopes:
        raise ConfigError("Gmail read-only scope is required")
    return scopes


def cmd_auth_add(args) -> int:
    store = AccountStore()
    scopes = _readonly_scopes(
        args.scopes, drafts=args.drafts, manage=args.manage, contacts=args.contacts
    )
    if args.alias:
        _check_alias(args.alias)
    existing = next((a for a in store.list() if a.alias == args.alias), None)
    if existing and not (args.reauth or args.force):
        raise AccountExists(f"alias {args.alias!r} already exists; use --reauth")
    expected_email = args.email or (existing.email if existing else None)
    if existing and args.email and args.email.casefold() != existing.email.casefold():
        raise ConfigError("Reauthorization must keep the existing mailbox; use a new alias")
    if args.client_secrets:
        client_id, client_secret = load_client_secrets(args.client_secrets)
    elif args.client_id and args.client_secret:
        client_id, client_secret = args.client_id, args.client_secret
    elif args.client_id or args.client_secret:
        raise ConfigError("Both --client-id and --client-secret are required")
    elif args.client_account:
        source = store.get(args.client_account)
        if source.auth_type != OAUTH or not source.client_id or not source.client_secret:
            raise ConfigError("Selected account does not have an installed-app OAuth client")
        client_id, client_secret = source.client_id, source.client_secret
        print(f"Using explicitly selected client from {source.alias!r}; audience is unverified")
    elif existing and existing.auth_type == OAUTH:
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
        # Google may echo "openid" alongside userinfo.email; it grants no mailbox access.
        granted = [s for s in token.scope.split() if s != "openid"]
        requested_compose = config.COMPOSE_SCOPE in scopes
        requested_manage = config.MODIFY_SCOPE in scopes
        requested_contacts = config.CONTACTS_READONLY_SCOPE in scopes
        try:
            scopes = _readonly_scopes(
                ",".join(granted),
                allow_manage=requested_manage,
                allow_contacts=requested_contacts,
            )
        except ConfigError as exc:
            raise ConfigError(f"{exc}; Google granted: {token.scope}") from None
        if requested_compose and config.COMPOSE_SCOPE not in scopes:
            raise ConfigError(
                "Draft access (gmail.compose) was requested but not granted; no account "
                "saved. Tick the compose permission on Google's consent screen and retry. "
                f"Google granted: {token.scope}"
            )
        if requested_manage and not _MANAGE_ONLY <= set(scopes):
            raise ConfigError(
                "Manage access (gmail.modify + gmail.settings.basic) was requested but not "
                "granted; no account saved. Tick both permissions on Google's consent "
                f"screen and retry. Google granted: {token.scope}"
            )
        if requested_contacts and not _CONTACTS_ONLY <= set(scopes):
            raise ConfigError(
                "Contacts access (contacts.readonly) was requested but not granted; no "
                "account saved. Tick the contacts permission on Google's consent screen "
                f"and retry. Google granted: {token.scope}"
            )
    try:
        email = asyncio.run(_profile_email(token.access_token)).strip()
    except MultiGmailError as exc:
        raise ConfigError(
            f"authorized, but reading the mailbox address failed ({exc}); no account "
            "was stored. If the consent screen offered a Gmail checkbox, leave it ticked, "
            "and check the Gmail API is enabled in the OAuth client's project."
        ) from exc
    if not email or "@" not in email:
        raise ConfigError("Gmail returned no mailbox address; no account was stored.")
    if expected_email and email.casefold() != expected_email.strip().casefold():
        raise ConfigError(
            f"authorized mailbox {email!r} does not match expected address "
            f"{expected_email!r}; no account was stored. Run auth add again and select "
            "the expected mailbox."
        )
    if not token.refresh_token:
        raise AuthError("Google returned no refresh token; no account saved")
    alias = _check_alias(args.alias or (email.split("@")[0] if email else "account"))
    existing = next((a for a in store.list() if a.alias == alias), None)
    if (
        existing is not None
        and args.reauth
        and not args.force
        and existing.email
        and existing.email.casefold() != email.casefold()
    ):
        # --reauth renews this alias's grant; it must not silently re-point the
        # alias at another inbox (and drop the one it was connected to).
        raise ConfigError(
            f"alias {alias!r} is {existing.email}, but you authorized {email}; no "
            f"account was changed. Re-run and pick {existing.email} in the chooser, or "
            f"connect {email} under a new alias."
        )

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
            # A re-consent renews the grant; it keeps the human's send switch as long
            # as draft access (which drafts.send needs) is still granted.
            send_enabled=bool(
                existing is not None
                and existing.send_enabled
                and config.COMPOSE_SCOPE in scopes
            ),
        ),
        overwrite=args.reauth or args.force,
    )
    if existing is not None:
        purge_cached_token(alias)  # the old grant's access token must not be reused
    print(f"Verified and connected {email} as {alias!r}. Other accounts are unchanged.")
    return 0


def cmd_auth_delegate(args) -> int:
    """Attach mailboxes via Workspace domain-wide delegation (zero user prompts)."""
    store = AccountStore()
    info = load_service_account(args.service_account)
    sa_path = str(Path(args.service_account).expanduser().resolve())
    scopes = _readonly_scopes(args.scopes)

    subjects = list(args.subject or [])
    if args.subjects_file:
        subjects += [
            line.strip()
            for line in Path(args.subjects_file).expanduser().read_text().splitlines()
            if line.strip() and not line.startswith("#")
        ]
    if not subjects:
        raise ConfigError("pass --subject user@domain (repeatable) or --subjects-file")

    accounts = []
    for subject in subjects:
        # --alias only makes sense when attaching exactly one mailbox.
        default_alias = subject.split("@")[0]
        alias = _check_alias(args.alias if args.alias and len(subjects) == 1 else default_alias)
        accounts.append(
            Account(
                alias=alias,
                email=subject,
                auth_type=DELEGATED,
                scopes=scopes,
                service_account_file=sa_path,
                subject=subject,
                note=args.note,
            )
        )

    def same_delegation(existing: Account, new: Account) -> bool:
        # Re-running delegate for the same mailbox updates it in place. Anything
        # else under that alias (an OAuth mailbox, another subject) is never
        # replaced: that would discard a working grant.
        return existing.auth_type == DELEGATED and (
            (existing.subject or existing.email).casefold() == new.subject.casefold()
        )

    try:
        store.add_many(accounts, replace_if=same_delegation)
    except AccountExists as exc:
        raise ConfigError(
            f"{exc}. Nothing was attached. Give a clashing mailbox its own name with "
            "`auth delegate --subject <addr> --alias <name>`."
        ) from exc
    added = [a.alias for a in accounts]
    print(
        f"attached {len(added)} mailbox(es) via delegation: {', '.join(added)}\n"
        f"service account client id {info.get('client_id')} must hold these scopes "
        f"in the Workspace admin console: {','.join(scopes)}"
    )
    return 0


def cmd_auth_list(args) -> int:
    store = AccountStore()
    rows = [a.public() for a in store.list()]
    if args.json:
        _emit(rows, True)
        return 0
    if not rows:
        print("no accounts connected; run: multigmail auth add --client-secrets client.json")
        return 0
    width = max(len(r["alias"]) for r in rows)
    for row in rows:
        flags = []
        if row["needs_reauth"]:
            flags.append("NEEDS-REAUTH")
        if row["disabled"]:
            flags.append("disabled")
        if row.get("send_enabled"):
            flags.append("SEND")
        print(f"{row['alias']:<{width}}  {row['email']:<32} {row['auth']:<9} {' '.join(flags)}")
    return 0


def cmd_auth_remove(args) -> int:
    store = AccountStore()
    account = store.get(args.alias)
    if args.revoke and account.refresh_token:

        async def do_revoke():
            async with httpx.AsyncClient(timeout=30.0) as client:
                return await revoke(client, account.refresh_token)

        print("revoked at Google" if asyncio.run(do_revoke()) else "revoke call failed")
    store.remove(args.alias)
    purge_cached_token(args.alias)
    print(f"removed {args.alias!r}")
    return 0


def cmd_auth_send(args) -> int:
    """Switch the send tier on or off for one mailbox. Human-only: no MCP tool calls this."""
    store = AccountStore()
    account = store.get(args.alias)
    if args.on:
        if config.COMPOSE_SCOPE not in (account.scopes or []):
            raise ConfigError(
                f"{args.alias!r} has no draft access; first run: multigmail auth add "
                f"--alias {args.alias} --email {account.email} --reauth --drafts"
            )
        store.update(args.alias, send_enabled=True)
        print(
            f"send ON for {args.alias!r} ({account.email}): gmail_send_draft may now send "
            "saved drafts from this mailbox. Turn off with --off."
        )
    else:
        store.update(args.alias, send_enabled=False)
        print(f"send OFF for {args.alias!r} ({account.email}).")
    return 0


def cmd_auth_test(args) -> int:
    async def run(multi: MultiGmail):
        return await multi.status(accounts=args.accounts or None, probe=True)

    result = asyncio.run(_with_runtime(run))
    _emit(result, args.json)
    return 0 if result["healthy"] == result["count"] else 1


def cmd_keygen(_args) -> int:
    from cryptography.fernet import Fernet

    print(Fernet.generate_key().decode())
    return 0


# --------------------------------------------------------------------------- #
# portability: move credentials between machines without a browser
# --------------------------------------------------------------------------- #

def cmd_export(args) -> int:
    store = AccountStore()
    doc = store.file.read({"version": 1, "accounts": {}})
    out = Path(args.out).expanduser()
    if args.plaintext:
        write_private(out, json.dumps(doc, indent=2).encode())
        print(f"wrote PLAINTEXT credentials to {out} -- treat as a password file")
    else:
        from .crypto import SecretFile

        SecretFile(out, load_key()).write(doc)
        print(f"wrote encrypted credentials to {out}; the target machine needs the same key")
    return 0


def cmd_import(args) -> int:
    src = Path(args.path).expanduser()
    raw = src.read_bytes()
    try:
        doc = json.loads(raw)
    except json.JSONDecodeError:
        from .crypto import SecretFile

        doc = SecretFile(src, load_key()).read({})
    store = AccountStore()
    accounts = []
    for alias, record in doc.get("accounts", {}).items():
        record["alias"] = alias
        accounts.append(Account(**record))
    # All or nothing: a clash on record 3 must not leave records 1-2 half-imported.
    store.add_many(accounts, overwrite=args.force)
    for account in accounts:
        purge_cached_token(account.alias)
    print(f"imported {len(accounts)} account(s); no browser round-trip needed")
    return 0


# --------------------------------------------------------------------------- #
# queries
# --------------------------------------------------------------------------- #

def cmd_search(args) -> int:
    async def run(multi: MultiGmail):
        return await multi.search(
            query=args.query or None,
            accounts=args.accounts or None,
            limit=args.limit,
            include_body=args.body,
            include_spam_trash=args.include_spam_trash,
            kind="threads" if args.threads else "messages",
        )

    result = asyncio.run(_with_runtime(run))
    if args.json:
        _emit(result, True)
        return 0
    for row in result["results"]:
        print(
            f"[{row['acct']}] {row.get('date','?')}  {row.get('from','')}\n"
            f"    {row.get('subject','(no subject)')}\n"
            f"    {row['uid']}"
        )
    for err in result.get("errors", []):
        print(f"! {err['acct']}: {err['message']}", file=sys.stderr)
    if result.get("cursor"):
        print(f"-- more results available (cursor {result['cursor']})")
    return 0


def cmd_read(args) -> int:
    async def run(multi: MultiGmail):
        if args.thread:
            return await multi.get_thread(args.uid)
        return await multi.get_message(args.uid)

    _emit(asyncio.run(_with_runtime(run)), args.json)
    return 0


def cmd_labels(args) -> int:
    async def run(multi: MultiGmail):
        return await multi.labels(args.accounts or None)

    _emit(asyncio.run(_with_runtime(run)), args.json)
    return 0


def cmd_draft(args) -> int:
    """Save a draft (optionally with local attachments). Never sends."""
    if (args.body is None) == (args.body_file is None):
        raise ConfigError("give exactly one of --body or --body-file")
    body = args.body if args.body is not None else Path(args.body_file).read_text(encoding="utf-8")
    html = Path(args.html_file).read_text(encoding="utf-8") if args.html_file else None

    async def run(multi: MultiGmail):
        return await multi.save_draft(
            args.account, args.to, args.subject, body,
            cc=args.cc, bcc=args.bcc, html_body=html, attachments=args.attach,
        )

    _emit(asyncio.run(_with_runtime(run)), args.json)
    return 0


def cmd_send_draft(args) -> int:
    """Send one saved draft. Needs the human's send switch and an explicit --yes."""
    if not args.yes:
        raise ConfigError("sending cannot be undone; add --yes once the human has approved it")

    async def run(multi: MultiGmail):
        return await multi.send_draft(args.account, args.draft_id)

    _emit(asyncio.run(_with_runtime(run)), args.json)
    return 0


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
        prog="multigmail",
        description="Read and search many Gmail accounts through one connector.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    auth = sub.add_parser("auth", help="connect and manage mailboxes").add_subparsers(
        dest="auth_command", required=True
    )

    setup = auth.add_parser("configure", help="set the default Desktop OAuth client")
    setup.add_argument("--client-secrets", required=True)
    setup.add_argument("--audience", choices=["external", "internal"], required=True)
    setup.add_argument("--domain", help="Workspace domain for an internal client")
    setup.set_defaults(func=cmd_auth_configure)

    add = auth.add_parser("add", help="authorize and verify one mailbox")
    add.add_argument("--alias", help="short name used by the query commands")
    add.add_argument("--email", help="expected address; prefills the Google account chooser")
    add.add_argument("--client-secrets", help="OAuth client JSON from Google Cloud console")
    add.add_argument("--client-id")
    add.add_argument("--client-secret")
    add.add_argument("--client-account", help="explicitly reuse this account's OAuth client")
    add.add_argument("--browser", choices=["edge", "default"],
                     default=config.DEFAULT_BROWSER,
                     help="default: Edge on Windows, the system browser elsewhere")
    add.add_argument("--scopes", help="comma separated; defaults to gmail.readonly")
    add.add_argument(
        "--drafts",
        action="store_true",
        help="also request gmail.compose so the connector can save drafts (it never sends)",
    )
    add.add_argument(
        "--manage",
        action="store_true",
        help="implies --drafts; also request gmail.modify + gmail.settings.basic for "
        "labels and filters (it never sends, trashes or deletes)",
    )
    add.add_argument(
        "--contacts",
        action="store_true",
        help="also request contacts.readonly so the connector can search Google Contacts "
        "(read-only; never creates or edits a contact)",
    )
    add.add_argument("--port", type=int, default=0, help="loopback port (0 = ephemeral)")
    add.add_argument("--no-browser", action="store_true", help="print the URL only")
    add.add_argument("--reauth", action="store_true", help="replace an existing alias")
    add.add_argument("--force", action="store_true", help=argparse.SUPPRESS)
    add.add_argument("--note")
    add.set_defaults(func=cmd_auth_add)

    dele = auth.add_parser(
        "delegate",
        help="attach Workspace mailboxes via domain-wide delegation (no user prompts)",
    )
    dele.add_argument("--service-account", required=True, help="service account key JSON")
    dele.add_argument("--subject", action="append", help="mailbox to impersonate (repeatable)")
    dele.add_argument("--subjects-file", help="newline separated list of mailboxes")
    dele.add_argument("--alias", help="alias when attaching exactly one mailbox")
    dele.add_argument("--scopes")
    dele.add_argument("--note")
    dele.set_defaults(func=cmd_auth_delegate)

    lst = auth.add_parser("list", help="show connected mailboxes")
    lst.add_argument("--json", action="store_true")
    lst.set_defaults(func=cmd_auth_list)

    rm = auth.add_parser("remove", help="forget a mailbox")
    rm.add_argument("alias")
    rm.add_argument("--revoke", action="store_true", help="also revoke the grant at Google")
    rm.set_defaults(func=cmd_auth_remove)

    snd = auth.add_parser(
        "send", help="allow (or stop) gmail_send_draft sending saved drafts from a mailbox"
    )
    snd.add_argument("alias")
    onoff = snd.add_mutually_exclusive_group(required=True)
    onoff.add_argument("--on", action="store_true")
    onoff.add_argument("--off", action="store_true")
    snd.set_defaults(func=cmd_auth_send)

    test = auth.add_parser("test", help="mint a token for each mailbox and call Gmail")
    test.add_argument("accounts", nargs="*")
    test.add_argument("--json", action="store_true")
    test.set_defaults(func=cmd_auth_test)

    keygen = sub.add_parser("keygen", help="print a master key for MULTIGMAIL_MASTER_KEY")
    keygen.set_defaults(func=cmd_keygen)

    exp = sub.add_parser("export", help="export credentials for another machine")
    exp.add_argument("--out", required=True)
    exp.add_argument("--plaintext", action="store_true")
    exp.set_defaults(func=cmd_export)

    imp = sub.add_parser("import", help="import credentials exported elsewhere")
    imp.add_argument("path")
    imp.add_argument("--force", action="store_true", help="overwrite existing aliases")
    imp.set_defaults(func=cmd_import)

    search = sub.add_parser("search", help="search every connected mailbox at once")
    search.add_argument("query", nargs="?", default="", help="Gmail query syntax")
    search.add_argument("-a", "--accounts", action="append")
    search.add_argument("-n", "--limit", type=int, default=25)
    search.add_argument("--threads", action="store_true")
    search.add_argument("--body", action="store_true")
    search.add_argument("--include-spam-trash", action="store_true")
    search.add_argument("--json", action="store_true")
    search.set_defaults(func=cmd_search)

    read = sub.add_parser("read", help="print one message or thread")
    read.add_argument("uid")
    read.add_argument("--thread", action="store_true")
    read.add_argument("--json", action="store_true")
    read.set_defaults(func=cmd_read)

    labels = sub.add_parser("labels", help="list labels per mailbox")
    labels.add_argument("-a", "--accounts", action="append")
    labels.add_argument("--json", action="store_true")
    labels.set_defaults(func=cmd_labels)

    draft = sub.add_parser("draft", help="save a draft in one mailbox (never sends)")
    draft.add_argument("-a", "--account", required=True, help="alias or email")
    draft.add_argument("--to", action="append", required=True)
    draft.add_argument("--cc", action="append")
    draft.add_argument("--bcc", action="append")
    draft.add_argument("--subject", required=True)
    draft.add_argument("--body", help="plain text body")
    draft.add_argument("--body-file", help="UTF-8 file holding the plain text body")
    draft.add_argument("--html-file", help="UTF-8 HTML alternative body")
    draft.add_argument(
        "--attach", action="append",
        help="local file to attach (repeatable); only inside MULTIGMAIL_ATTACH_ROOTS",
    )
    draft.add_argument("--json", action="store_true")
    draft.set_defaults(func=cmd_draft)

    sendd = sub.add_parser(
        "send-draft", help="send one saved draft (mailbox must be switched on with auth send)"
    )
    sendd.add_argument("account", help="alias or email")
    sendd.add_argument("draft_id")
    sendd.add_argument("--yes", action="store_true", help="confirm the human approved sending")
    sendd.add_argument("--json", action="store_true")
    sendd.set_defaults(func=cmd_send_draft)

    serve = sub.add_parser(
        "serve", help="run the MCP server on stdio (or --http for one shared server)",
    )
    serve.add_argument(
        "--http", action="store_true",
        help="serve streamable HTTP on 127.0.0.1 only, for every client on this machine",
    )
    serve.add_argument(
        "--port", type=int, default=8766, help="loopback port for --http (default 8766)",
    )
    serve.set_defaults(func=cmd_serve)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except MultiGmailError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
