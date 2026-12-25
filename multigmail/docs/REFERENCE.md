# multigmail reference

The [README](../README.md) covers installing and setting up. This page has the detail.

## Persistent multi-account authorization

Google can expire or revoke a grant. External apps in Testing with Gmail scopes normally
have seven-day refresh tokens. Production status removes that testing expiry but does not
guarantee permanent access. Local code cannot bypass Google's audience or consent policy.

| Mechanism | Effect |
|---|---|
| `access_type=offline` + `prompt=select_account consent` on the auth URL | Google returns a durable refresh token (omitting `consent` is the usual cause of repeat prompts) |
| `select_account` in that prompt | Chooser is forced, so mailbox N+1 cannot silently reauthorize mailbox 1 under a new alias; a repeat address is refused naming the alias that holds it |
| Refresh token encrypted at rest (Fernet), reloaded on start | Survives process restart, reboot, machine move |
| Access token cached in memory + encrypted on disk | Restart reuses a live token; no token call at all |
| Per-alias `asyncio.Lock` around refresh | 20 concurrent mailbox calls -> 1 token request |
| 401 mid-flight -> force refresh -> replay once | Expired token is a non-event, not a prompt |
| `invalid_grant` -> `needs_reauth` on that alias only | One revoked mailbox never blocks the others |
| Explicitly configured default OAuth client | Adding an account never silently inherits the first mailbox's client |
| Expected address checked against Gmail profile | Wrong account selection cannot be saved under the requested address |
| Token cache bound to credentials | Reauthorization invalidates the old cached access token |
| `export` / `import` | Move credentials to another machine with no browser |
| Domain-wide delegation | Workspace only: requires an existing administrator grant; does not cover consumer Gmail |

## Connecting accounts

`--email` is an expected address as well as a chooser hint. The CLI always reads
the authorized address from Gmail and refuses to save an account if it differs
from `--email`. A failed attempt leaves existing stored accounts unchanged.

The audience option records the Google Cloud setting you configured; it cannot change
or verify Google's audience. Existing connected accounts keep their own clients and
tokens. The default client is stored encrypted separately. Reauthorizing an existing
alias uses its original client unless explicitly overridden. `--client-secrets` supplies
a client for one login; `--client-account ALIAS` explicitly reuses an existing account's
client when you know it is suitable. Unknown legacy clients are not reused implicitly.

The sign-in opens in Edge on Windows and in the system browser elsewhere; `--browser`
chooses. The link is also printed, and `--no-browser` only prints it. Successful callback receipt is followed by
a Gmail profile check before anything is saved. A mismatched identity preserves all
existing accounts.

Google Workspace domain (zero user prompts, any mailbox in the domain):

```
multigmail auth delegate --service-account sa.json --subjects-file people.txt
```
Admin console > Security > API controls > Domain-wide delegation: grant the
service account's `client_id` the scope `https://www.googleapis.com/auth/gmail.readonly`.

Move an existing setup to another host without re-authorizing:

```
multigmail export --out creds.enc        # encrypted with the current master key
multigmail import creds.enc              # on the target host
```

## MCP server

```json
{
  "mcpServers": {
    "multigmail": {
      "command": "multigmail",
      "args": ["serve"],
      "env": { "MULTIGMAIL_HOME": "~/.config/multigmail" }
    }
  }
}
```

### One shared server for every client

Instead of each session starting its own stdio copy, run one server and point every client
at it:

```
multigmail serve --http --port 8766      # streamable HTTP on 127.0.0.1:8766/mcp
```

- It binds `127.0.0.1` only. Requests with any other Host header (421) or with any
  `Origin` header (403, so no browser page) are refused. Loopback without a token gives
  the same access as before: any process running as you can already run `multigmail`.
- The account store is re-read when it changes, so `multigmail auth add --reauth` in a
  terminal takes effect without restarting the server.
- Under `pythonw` (no console) its output goes to `serve-http.log` in the multigmail home,
  which starts over at 5 MB and keeps one older copy.
- To start it at logon on Windows, make a scheduled task that runs
  `pythonw.exe -X utf8 -m multigmail serve --http --port 8766`.
- Clients: `claude mcp add --scope user --transport http multigmail http://127.0.0.1:8766/mcp`
  (once per `CLAUDE_CONFIG_DIR`); Codex `[mcp_servers.multigmail] url = "http://127.0.0.1:8766/mcp"`;
  `gemini mcp add --scope user --transport http multigmail <url>`;
  `grok mcp add --transport http multigmail <url>`.
- A client inside WSL with NAT networking cannot reach a server on Windows loopback.

### Tools

| Tool | Args | Returns |
|---|---|---|
| `gmail_accounts` | `probe=true` | `{count, healthy, accounts[{alias,email,auth,ok,messages_total,needs_reauth}]}` |
| `gmail_search` | `query`, `accounts[]`, `limit=25`, `cursor`, `threads=false`, `include_body=false`, `include_spam_trash=false`, `labels[]` | `{count, accounts[], results[], cursor?, errors?}` |
| `gmail_get_message` | `uid`, `max_body_chars=50000` | message + decoded `body` + `attachments[]` |
| `gmail_get_thread` | `uid`, `max_body_chars=20000` | `{count, subject, messages[]}` oldest first |
| `gmail_get_raw` | `uid` | `{raw}` base64url RFC 2822 |
| `gmail_labels` | `accounts[]` | `{accounts:{alias:[{id,name,type}]}}` |
| `contacts_search` | `query`, `accounts[]`, `limit=10` (1-30 per account) | `{accounts:{alias:[{resource,name,emails[],phones[]}]}, errors?, note?}`. Contacts tier only |
| `gmail_get_attachment` | `uid`, `attachment_id`, `save_to?` (bare file name; written into `MULTIGMAIL_DOWNLOAD_DIR`, never overwrites) | base64 `data`, or `{saved_to,bytes}`; > `MULTIGMAIL_MAX_ATTACHMENT_BYTES` -> `too_large` |
| `gmail_connect_help` | - | connect instructions + aliases needing reauth, `drafts_enabled`, `manage_enabled` |
| `gmail_create_draft` | `account`, `to`, `subject`, `body`, `cc?`, `bcc?`, `html_body?`, `reply_to_uid?`, `attachments[]?` | saves a draft; `reply_to_uid` makes it a threaded reply. Drafts tier |
| `gmail_update_draft` | `account`, `draft_id`, and the same fields | replaces a saved draft. Drafts tier |
| `gmail_create_label` | `account`, `name`, `label_list_visibility`, `message_list_visibility` | `{id, name}` (existing label if the name exists) |
| `gmail_modify_labels` | `uids[]` (<=100), `add[]`, `remove[]`, `threads=false` | per-uid `results[]` |
| `gmail_list_filters` | `account` | `filters[{id, criteria, action}]`, label ids as names |
| `gmail_create_filter` | `account`, `criteria{}`, `action{addLabels,removeLabels}` | created filter |
| `gmail_delete_filter` | `account`, `filter_id` | `{deleted}` |
| `gmail_forward_prepare` | `uid`, `to`, `cc?`, `note?` | saves a forward draft (original attachments included); `{draft_id, to, cc, subject, attachments, preview}` where `preview` is fixed-format text with the recipients and the whole original email |
| `gmail_send_draft` | `account`, `draft_id` | sends that saved draft; `{sent, message_id, thread, to, cc, subject}`. Send tier only |

Semantics:
- `accounts` omitted = every enabled mailbox.
- `uid` = `<alias>:<message_or_thread_id>`. Opaque; pass results back verbatim.
- Results are one globally merged newest-first list, not per-account buckets.
- Tools return `{ok:false, code, message}` instead of raising; a per-account failure
  appears in `errors[]` while the other mailboxes still return hits.
- `cursor` is single-use and expires after `MULTIGMAIL_CURSOR_TTL` seconds (default 900).
- `include_body=true` hydrates with `format=full` (bodies + `attachments[]`); without it rows use `format=metadata` (headers only, cheaper).
- Unreadable messages -> `errors[]` entry (`N message(s) skipped`); all unreadable -> account error, others still return; deleted-since-list (404) silently skipped.

`query` is Gmail search syntax: `from:`, `to:`, `subject:`, `label:`, `is:unread`,
`has:attachment`, `newer_than:7d`, `after:2026/01/01`, `"exact phrase"`, `OR`, `-term`.

### Manage tier (opt-in triage)

The label and filter tools need one re-consent per account with `--manage` (implies
`--drafts`; adds `gmail.modify` + `gmail.settings.basic`):

```
multigmail auth add --alias <name> --email <address> --reauth --manage
```

Without it they return `{ok:false, code:"manage_not_enabled"}` with that command.
Allowed: archive (remove `INBOX`), mark read (remove `UNREAD`), star/important/user
labels, untrash (remove `TRASH`), create labels, label-only filters, delete filters.
Hard refusals (nothing is written): adding `TRASH` or `SPAM`, any `forward` filter
action, any uid whose account lacks the manage tier. Pass `threads=true` to
`gmail_modify_labels` when the uids came from `gmail_search(threads=true)`. Gmail
allows at most one user label per filter. This tier never sends, trashes or
permanently deletes mail: `GmailClient._guard` allow-lists the exact endpoints.

### Contacts tier (opt-in, read-only)

`contacts_search` reads Google Contacts through the People API
(`people:searchContacts`, scope `contacts.readonly`). It is granted per account with
one re-consent. Repeat the flags the account was connected with, and add `--contacts`:

```
multigmail auth add --alias <name> --email <address> --reauth --contacts
```

Without it, a named account returns `{code:"contacts_not_enabled"}` in `errors[]` with
that command. Omitting `accounts` searches only accounts that hold the grant.
Read-only by construction: `people.PeopleClient` allow-lists the single GET endpoint,
and `tests/test_people.py` fails if the module names a write verb. Contacts cannot be
created or edited through this connector.

Google requires the People API to be enabled in the OAuth client's Cloud project. If it
is not, the account returns the API's `accessNotConfigured` message.

### Send tier (opt-in, human-switched)

`gmail_send_draft` sends a draft that already exists (Gmail `drafts.send`). It needs
draft access plus a per-account switch only the human sets in a terminal:

```
multigmail auth send <alias> --on     # --off to stop
```

Without it the tool returns `{ok:false, code:"send_not_enabled"}`. No MCP tool can
flip the switch; a `--reauth` keeps it while draft access is still granted. There
is still no compose-and-send (`messages.send`), trash, delete or forward-filter path.

Drafts may carry local files (`attachments` on `gmail_create_draft` /
`gmail_update_draft`, `--attach` on the CLI). They are read only from
`MULTIGMAIL_ATTACH_ROOTS` (`os.pathsep`-separated, default `~/Documents`); paths
outside those folders after resolving links, hidden files or folders, and more than
18 MB in total are refused.

The same path from a terminal (two steps, so the draft can be checked first):

```
multigmail draft -a work --to a@b.com --subject "Report" --body-file body.txt \
  --html-file body.html --attach ~/Documents/report.pdf
multigmail send-draft work <draft_id> --yes
```

Forwarding: `gmail_forward_prepare` builds the forward as a draft and returns
`preview`. The assistant prints `preview` verbatim, waits for the human's yes or
no, and only on yes calls `gmail_send_draft`. That order is an instruction to
the assistant, not something the server can check, so keep the client's own approval
prompt on for `gmail_send_draft`.

## CLI

```
multigmail search "from:billing newer_than:30d" -n 20        # all mailboxes
multigmail search "invoice" -a work -a finance --threads --json
multigmail read work:18f2a1b3c4d5e6f7 --json
multigmail read work:18f2a1b3c4d5e6f7 --thread
multigmail labels --json
multigmail auth remove work --revoke
multigmail keygen
```

## Merge algorithm

Gmail returns each account newest-first, so `search` runs a k-way merge over the
accounts and always emits the globally newest unemitted item. Message metadata is
hydrated lazily in chunks, so a 3-result page does not fetch 60 messages. Partially
consumed per-account state (remaining ids, hydrated leftovers, Gmail page token)
is parked server-side under an opaque `cursor`, which is what keeps ordering exact
across page boundaries.

## Security model

| Item | Handling |
|---|---|
| Refresh tokens, client secrets | Fernet-encrypted; 0600 on Unix, user/SYSTEM-only protected DACL on Windows |
| Access tokens | Encrypted cache; never logged or returned by any tool |
| Key source | `MULTIGMAIL_MASTER_KEY` > `MULTIGMAIL_PASSPHRASE` (scrypt) > generated `master.key` |
| Scope | `gmail.readonly`; opt-in `contacts.readonly`; opt-in `gmail.compose` (drafts) and `gmail.modify` + `gmail.settings.basic` (labels/filters). Send = `drafts.send` only, per-account human switch. No compose-and-send, trash, delete or forward-filter surface |
| Account listings | `Account.public()` redacts every secret |
| Wrong key | Reported as a clear error; the store is never overwritten or deleted |

## Environment

| Var | Default | Meaning |
|---|---|---|
| `MULTIGMAIL_HOME` | `~/.config/multigmail` | State directory |
| `MULTIGMAIL_MASTER_KEY` | - | Fernet key (from `multigmail keygen`) |
| `MULTIGMAIL_PASSPHRASE` | - | scrypt-derived key alternative |
| `MULTIGMAIL_ACCOUNT_CONCURRENCY` | 8 | In-flight fetches per mailbox |
| `MULTIGMAIL_GLOBAL_CONCURRENCY` | 32 | In-flight fetches overall |
| `MULTIGMAIL_PAGE_SIZE` | 50 | Ids per Gmail list page |
| `MULTIGMAIL_HYDRATE_CHUNK` | 10 | Messages hydrated per merge step |
| `MULTIGMAIL_MAX_RETRIES` | 4 | Retries on 429/5xx/403-rateLimit/network |
| `MULTIGMAIL_CURSOR_TTL` | 900 | Cursor lifetime, seconds |
| `MULTIGMAIL_DOWNLOAD_DIR` | `$MULTIGMAIL_HOME/downloads` | Only dir `save_to` writes into |
| `MULTIGMAIL_MAX_ATTACHMENT_BYTES` | 52428800 | Attachment size cap |
| `MULTIGMAIL_ATTACH_ROOTS` | `~/Documents` | Folders a draft may attach files from |

Read at import; set before starting the server.

## Layout

```
src/multigmail/
  config.py       paths, endpoints, tunables
  crypto.py       Fernet at rest, 0600 writes, key resolution
  store.py        account registry, cross-process mtime reload
  oauth.py        PKCE loopback flow, refresh, RS256 delegation JWTs
  credentials.py  token cache, single-flight refresh, reauth flagging
  http.py         retry/backoff, Retry-After
  gmail.py        per-account API calls, 401 replay
  people.py       Google Contacts search, read-only
  compose.py      builds drafts and forwards
  parse.py        MIME walk, body/attachment extraction, compact records
  aggregator.py   k-way merge, lazy hydration, error isolation
  cursors.py      TTL cursor store
  server.py       MCP tools
  cli.py          auth / search / read / export / serve
```

## Test

```
pytest -q          # fake Google at httpx transport; callback/MCP tests use local processes/sockets
ruff check src tests
```

CI (`.github/workflows/multigmail-ci.yml`) runs the suite on Linux with Python 3.10 to 3.13 and
on Windows with 3.13, and lints, for every push to `main` and every pull request. Two of the tests
launch `python -m multigmail serve` and complete a real MCP stdio handshake, so a
break in transport, tool registration, or serialization fails CI rather than a client.

## Limits

- Never trashes or deletes mail. Drafts, labels and filters, contacts and sending are opt-in.
- Cursors live in the server process; restarting invalidates open pages.
- Thread mode returns conversation summaries; use `gmail_get_thread` for bodies.
- Rate limiting is per-process; several processes on one mailbox can still hit quota.
