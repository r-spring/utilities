# Repo conventions

Purpose: read-only multi-account Gmail connector, plus opt-in read-only Google Contacts
search (MCP server + CLI). See README.md and docs/REFERENCE.md.

## Invariants
- Contacts (People API) is read-only: `people.PeopleClient` allow-lists the single GET
  `/people:searchContacts`. Never add a create, update or delete path; tests/test_people.py
  greps the module for write verbs. The contacts scope is granted only with `--contacts`
  (`cli._readonly_scopes`), per account.
- Never trash, spam, permanently delete, forward, or compose-and-send. Writes are limited
  to drafts, the opt-in manage tier (labels + label-only filters) and the opt-in send
  tier (drafts.send only: send a saved draft), enforced by `gmail._guard`'s allow-list.
  Send needs `Account.send_enabled`, which only the human sets (`multigmail auth send`);
  no MCP tool may change it. No scopes beyond `config.ALLOWED_SCOPES`.
- Secrets never leave `store.py`/`crypto.py` in cleartext: no logging, no tool output,
  no plaintext disk write outside `export --plaintext`.
- Files holding secrets are created 0600 via `crypto.write_private` (never chmod after).
- Every added mailbox must work without re-authorizing existing ones.
- Per-account failures degrade that account only; `search`/`labels`/`status` collect
  them into `errors[]` and still return.
- MCP tools return structured `{ok:false, code, message}`; they never raise.
- No write to a caller/model-chosen path. Attachment saves: bare file name -> `config.download_dir()`, `O_EXCL`, validated before fetch. Email text can steer the model.
- Two aliases never share one mailbox, whatever the flags (`AccountStore.add_many`). `--reauth` keeps the alias's mailbox.
- Cached access token reusable only while `credentials.fingerprint(account)` matches; grant changes must not bypass it.

## Conventions
- Tool/record keys stay terse (`uid`, `acct`, `subj`-style); results are model-facing.
- New Gmail calls go through `GmailClient._call` (token + 401 replay) and
  `HttpClient.request_json` (retry/backoff).
- New env tunables go in `config.Settings` with a `_int_env` default.
- Store mutations go through `AccountStore._locked()` (flock + re-read); batches via `add_many` (validate all, then write).
- Hydration errors: 404 skip silently; partial -> `errors[]`; whole chunk or `AuthError` -> account error.

## Test
- `pytest -q` — no network. `tests/conftest.py:FakeGoogle` is an httpx MockTransport
  standing in for the token endpoint and Gmail API; extend it rather than mocking
  internal functions.
- `FakeGoogle` must not be more generous than Gmail (e.g. `format=metadata` = headers only); a lenient fake hid a body bug.
- Unsafe-path tests (`../x`, `~/.bashrc`): running them against pre-fix code performs the write for real (it overwrote `~/.bashrc` once). Verify such a fix with paths under `tmp_path`, or `chdir` + `HOME` into `tmp_path`.
- `ruff check src tests` must pass.
