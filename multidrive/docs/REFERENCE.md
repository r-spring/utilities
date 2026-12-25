# multidrive reference

The [README](../README.md) covers installing and setting up. This page has the detail.

## Read only by default

| Layer | Enforcement |
|---|---|
| OAuth scope | An account is added with `https://www.googleapis.com/auth/drive.readonly` and nothing else, unless its holder passes `--write`. `openid`, `email` and `profile` echoed back by Google are ignored; any other scope (full `drive` without `--write`, `drive.file`, Gmail) is refused and nothing is saved. |
| Drive client | `drive._guard` allows only HTTP GET to `https://www.googleapis.com/drive/v3/` on the read path. Anything else raises `forbidden_operation` before a token is minted. |
| HTTP layer | The read entry points of `HttpClient` send GET only. An httpx request hook refuses every non GET request that is not the OAuth token or revoke POST, or one of the three writes below. |

`tests/test_read_only.py` proves this. `drive_download` writes only to the local disk.

## The write tier

Three tools write, and only for an OAuth account whose holder ran
`multidrive auth add --alias NAME --reauth --write` and approved Google's full `drive`
scope in the browser. Full `drive` is the narrowest scope that lets an app change a
file it did not create. Every other account answers `write_not_enabled`, before a token
is minted. An account connected through a service account (`auth delegate`) can never
hold the write tier.

| Tool | What it does | What stops it |
|---|---|---|
| `drive_replace` | Gives an existing stored file (Word, Excel, PDF, text) the content of a local file. Name, folder and sharing do not change. | `conflict` if the file's `modified` time is not the one the caller read; a different file type; a Google-native file; a trashed or view-only file; a local file identical to the Drive copy. The previous content is saved to `MULTIDRIVE_HOME\backups\<file id>\` first, and checked against Drive's checksum. |
| `drive_upload` | Adds a local file to a folder as a new file. `convert=true` turns an Office or text file into a Google Doc, Sheet or Slides file. | `name_exists` if the folder already holds that name (it never overwrites); a target that is not a folder, is trashed or cannot take new files. |
| `drive_doc_replace_text` | Replaces exact text in a Google Doc. | `count_mismatch` unless the text appears exactly `expect_count` times; a document that changed after it was counted. Google keeps the earlier version in the document's version history. |

To change a Word file: `drive_get` (note `modified`), `drive_download`, edit the local
copy, `drive_replace` with that `modified` value.

What can be sent, enforced below the tools:

| Layer | Enforcement |
|---|---|
| Allow-list | `http.WRITE_RULES` names the only three requests that may leave the process besides GET and the OAuth POSTs: `POST upload/drive/v3/files` (create), `PATCH upload/drive/v3/files/{id}` (replace content) and `POST docs.googleapis.com/v1/documents/{id}:batchUpdate`. Each rule fixes the method, the exact URL and the query parameters. `files.update` can also move a file through its `addParents` / `removeParents` parameters; those, and every parameter not listed in the rule, are refused. |
| Body | A create may carry only a name, one parent folder and an optional type. A content replace is the bare file bytes (`uploadType=media`), so no metadata can ride along. A Docs edit may contain only `replaceAllText` requests. |
| Never | No rule, client method or tool deletes, trashes, shares, copies, moves or renames anything, changes permissions or pins revisions. `tests/test_write.py` sends each of those and checks it is refused and never reaches the transport. |
| Uncertain outcome | A write is retried only when Google clearly did not act (429 and throttling 403s, and one replay after a 401). A network failure or 5xx raises `write_uncertain`: check the file before trying again. |
| Local files | `drive_upload` and `drive_replace` read a local path. They refuse anything inside `MULTIDRIVE_HOME` or multigmail's folder except the `downloads` and `backups` subfolders, so token stores and keys cannot be sent. Files above `MULTIDRIVE_MAX_UPLOAD_BYTES` (25 MB) are refused. |
| Kill switch | `MULTIDRIVE_WRITE=off` in the server's environment makes every write tool answer `write_disabled`. |

The write paths are tested against `tests/conftest.py:FakeGoogle`, not against Google.

Google Docs edits also need the **Google Docs API** enabled in the same Cloud project;
if it is off the tool answers `docs_api_disabled` with the link. Uploads and replaces
need only the Drive API.

## Google Cloud requirement: enable the Drive API

The Google Cloud project that owns the OAuth client must have the **Google Drive API**
enabled. The project NUMBER is the numeric prefix of the OAuth client id
(`<project number>-xxxx.apps.googleusercontent.com`); `multidrive auth show` prints it
(never the secret). If the API is off, every call returns code `drive_api_disabled` with
the project number and a link to enable it:
`https://console.cloud.google.com/apis/library/drive.googleapis.com?project=<number>`.
After enabling, wait a few minutes.

If the OAuth app's audience is External and in Testing, each account must be listed as a
test user. `drive.readonly` is a restricted scope; Testing works for listed test users,
and Google may show an "unverified app" screen that the account holder can accept.

## Configure the OAuth client

`auth configure --client-secrets client.json --audience external` takes a Desktop app
client. `auth configure --import-multigmail [FOLDER]` reuses the one multigmail has: it is
decrypted in memory with multigmail's key and encrypted again under multidrive's, and
nothing is written to the multigmail folder.

The import resolves multigmail's key exactly as multigmail does: `MULTIGMAIL_MASTER_KEY`,
else `MULTIGMAIL_PASSPHRASE` with its `salt.bin`, else its `master.key`.

## Connect accounts

The sign-in opens in Edge on Windows and in the system browser elsewhere; `--browser`
chooses. Adding an account never touches the grants already stored.

`--no-browser` prints the consent URL and waits for the loopback redirect (up to five
minutes). `--reauth` replaces an existing alias. The Google identity is checked through
Drive's `about.user` before anything is saved, so choosing the wrong account saves nothing.

### Turn writing on for an account

Only the account holder can do this, in a terminal, by approving Google's consent
screen ("See, edit, create, and delete all of your Google Drive files"):

```
multidrive auth add --alias work --email you@company.example --reauth --write
multidrive auth show        # the row now reads WRITE
```

Run the same command without `--write` to put the account back on read only. Google's
screen names delete because the scope allows it; multidrive has no code path that
deletes. After a change of tier, restart any open session that uses multidrive: a
server started before version 0.2.0 refuses a write-tier grant as "wider than
drive.readonly" and drops that account until it restarts.

An account attached with `auth delegate` (a service account acting for a Workspace
user) stays read only. That person can get write access only by signing in themselves
with `auth add --alias NAME --email ADDRESS --reauth --write`, which replaces the
delegated connection with their own grant (tested against a fake sign in only).
Think before doing it: the delegated connection
needs no sign in and does not lapse, and their own grant does need one. Google's
documentation also says an External OAuth app whose publishing status is Testing
issues refresh tokens that expire after 7 days, so check the app's status first.

Authorizing Drive with the same OAuth client that multigmail uses creates a separate
refresh token holding only `drive.readonly` (`include_granted_scopes=false`); the
multigmail Gmail tokens keep working. Caution: `auth remove ALIAS --revoke` revokes the
grant at Google, which for a shared client may also end multigmail's access for that
account. Plain `auth remove ALIAS` only forgets it locally.

## MCP server

### One shared server for every client

Instead of each session starting its own copy, run one server and point every client at it:

```
multidrive serve --http --port 8767      # streamable HTTP on 127.0.0.1:8767/mcp
```

- It binds `127.0.0.1` only, and refuses requests with any other Host header or with any
  `Origin` header, so no browser page can call it. It has no token: any program running as
  you can use it, as it could already run `multidrive`.
- The account store is re-read when it changes, so a new sign-in needs no restart.
- Under `pythonw` (no console) its output goes to `serve-http.log` in the multidrive home,
  which starts over at 5 MB and keeps one older copy.
- To start it at logon on Windows, make a scheduled task that runs
  `pythonw.exe -X utf8 -m multidrive serve --http --port 8767`.
- Claude Code: `claude mcp add --scope user --transport http multidrive http://127.0.0.1:8767/mcp`.
  Codex: `[mcp_servers.multidrive] url = "http://127.0.0.1:8767/mcp"`.

### Tools

| Tool | Args | Returns |
|---|---|---|
| `drive_accounts` | `probe=true` | `{count, healthy, accounts[{alias,email,ok,drive_user,needs_reauth}]}` |
| `drive_search` | `query`, `accounts[]`, `shared_drives=true`, `mime`, `modified_after`, `limit=25`, `cursor` | `{count, accounts[], q, results[], cursor?, capped?, incomplete?, errors?}` |
| `drive_get` | `uid` | metadata plus `path` |
| `drive_read` | `uid`, `max_chars=20000` | `{name, mime, via, chars, truncated, text}` |
| `drive_download` | `uid`, `dest_dir?` | `{path, bytes, mime, exported_from?}` |
| `drive_list` | `folder_uid?`, `account?`, `limit=100`, `cursor?` | `{acct, folder, count, results[], cursor?}` |
| `drive_shared_drives` | `accounts[]` | `{accounts:{alias:[{uid,name}]}, errors?}` |
| `drive_replace` (write) | `uid`, `local_path`, `expect_modified` | the file record plus `{bytes, md5Checksum, verified, previous_modified, previous_md5, backup_path}` |
| `drive_upload` (write) | `local_path`, `folder_uid?`, `account?`, `name?`, `convert=false` | the new file record plus `{bytes, md5Checksum, verified}` or `{converted_from}` |
| `drive_doc_replace_text` (write) | `uid`, `find`, `replace`, `expect_count`, `match_case=true` | `{uid, acct, name, link, occurrences_changed, expected, verified}` |

`drive_accounts` rows carry `write: true|false`. `verified` is true when Drive's MD5 of
the stored file equals the local file's.

Result records use terse keys: `uid` (`alias:fileId`), `acct`, `id`, `name`, `mime`,
`modified`, `owners`, `drive` (shared drive id or `my drive`), `parents`, `size`, `link`.

Semantics:

1. `accounts` omitted means every enabled account.
2. `drive_search` query: text containing Drive `q` syntax (` contains `, `=`, `<`, `>`,
   `mimeType`, `modifiedTime`, `in parents`, `fullText`, `sharedWithMe`, ...) passes
   through; otherwise it becomes `fullText contains '<escaped>'`. `trashed = false` is
   always added. `mime` accepts `doc`, `sheet`, `slides`, `pdf`, `folder` or a full mime
   type. `modified_after` accepts `2026-01-31`, an RFC 3339 timestamp, or `7d` / `24h` / `2w`.
3. Results are one merged list, newest `modifiedTime` first. Drive refuses `orderBy` on
   full text queries, so those fetch up to `MULTIDRIVE_FULLTEXT_WINDOW` results per account
   and sort locally; `capped` names accounts that had more.
4. `drive_read`: Google Docs and Slides export as `text/plain`; Google Sheets export as
   xlsx and every tab renders as CSV like text (openpyxl); PDFs are extracted with PyMuPDF;
   text types are decoded; shortcuts are followed. Anything else returns
   `{ok:false, code:"binary", message:"use drive_download ..."}`.
5. `drive_download`: Docs, Slides and Drawings export to PDF, Sheets to xlsx, other files
   download as stored. Default folder `MULTIDRIVE_HOME\downloads`; names are made Windows
   safe and never overwrite (`name (1).ext`).
6. Tools return `{ok:false, code, message}` instead of raising. A failing account appears
   in `errors[]` while the others still return.
7. `cursor` is single use and expires after `MULTIDRIVE_CURSOR_TTL` seconds.

## Rate limits and errors

| Condition | Handling |
|---|---|
| 429, 5xx, network errors | Retried |
| 403 `rateLimitExceeded` / `userRateLimitExceeded` | Retried |
| 403 `insufficientPermissions`, `forbidden`, other 403 | Not retried, code `forbidden` |
| 403 `accessNotConfigured` | Not retried, code `drive_api_disabled` with the fix |
| 403 `exportSizeLimitExceeded` | Not retried, code `export_too_large` |
| 404 | code `not_found` |
| 401 | Token refreshed once and the call replayed |

Retries back off exponentially with jitter, honor `Retry-After`, and stop at
`MULTIDRIVE_MAX_RETRIES` or when total sleep would exceed `MULTIDRIVE_RETRY_BUDGET`.

## Environment

| Var | Default | Meaning |
|---|---|---|
| `MULTIDRIVE_HOME` | `~/.config/multidrive` | State directory |
| `MULTIDRIVE_MASTER_KEY` | none | Fernet key |
| `MULTIDRIVE_PASSPHRASE` | none | scrypt derived key alternative |
| `MULTIDRIVE_ACCOUNT_CONCURRENCY` | 4 | In flight calls per account |
| `MULTIDRIVE_GLOBAL_CONCURRENCY` | 16 | In flight calls overall |
| `MULTIDRIVE_PAGE_SIZE` | 100 | Files per `files.list` page |
| `MULTIDRIVE_FULLTEXT_WINDOW` | 300 | Full text results sorted locally per account |
| `MULTIDRIVE_MAX_RETRIES` | 6 | Retry attempts per request |
| `MULTIDRIVE_RETRY_BUDGET` | 60 | Total seconds of retry sleep per request |
| `MULTIDRIVE_BACKOFF_CAP` | 32 | Largest single backoff, seconds |
| `MULTIDRIVE_REQUEST_TIMEOUT` | 60 | HTTP timeout, seconds |
| `MULTIDRIVE_CURSOR_TTL` | 900 | Cursor lifetime, seconds |
| `MULTIDRIVE_MAX_READ_BYTES` | 50000000 | Largest file `drive_read` pulls into memory |
| `MULTIDRIVE_MAX_DOWNLOAD_BYTES` | 2000000000 | Largest file `drive_download` writes |
| `MULTIDRIVE_PATH_DEPTH` | 25 | Parent folders walked by `drive_get` |
| `MULTIDRIVE_MAX_UPLOAD_BYTES` | 25000000 | Largest local file `drive_upload` / `drive_replace` sends |
| `MULTIDRIVE_WRITE` | on | `off` makes every write tool refuse in that process |

Read at import; set before starting the server.

## Security model

| Item | Handling |
|---|---|
| Refresh tokens, client secret | Fernet encrypted; user/SYSTEM only protected DACL on Windows (0600 on Unix) via `crypto.write_private` |
| Access tokens | Encrypted cache; never logged or returned |
| Account listings | `Account.public()` redacts every secret; `auth show` prints the project number, not the client id or secret |
| Token errors | Only Google's `error_description` is surfaced, never the raw payload |

## Layout

```
src/multidrive/
  config.py        paths, endpoints, scopes, tunables
  crypto.py        Fernet at rest, private writes, key resolution (own and multigmail's)
  scopes.py        the two tiers: drive.readonly by default, drive only when opted in
  store.py         account registry, cross process mtime reload
  client_config.py default OAuth client, multigmail import, project number
  oauth.py         PKCE loopback flow, refresh, revoke
  credentials.py   token cache, single flight refresh, reauth flagging
  http.py          GET client, the write allow-list (WRITE_RULES), transport guard, retries
  drive.py         per account Drive v3 reads, the three writes, tier check, 401 replay
  query.py         plain text vs q syntax, escaping, filters
  render.py        text extraction (xlsx, pdf, text), safe file names
  aggregator.py    k way merge, reads, downloads, listing, error isolation; replace,
                   upload and Google Docs text replace with their checks and backup
  cursors.py       TTL cursor store
  server.py        MCP tools
  cli.py           auth configure/add/show/remove, status, serve
```

## Test

```
pytest -q
ruff check src tests
```

`tests/conftest.py:FakeGoogle` is an httpx MockTransport for the token endpoint and the
Drive v3 API; no test touches the network. `tests/test_stdio_smoke.py` launches
`python -m multidrive serve` and completes a real MCP stdio handshake.
