# Repo conventions

Purpose: connector over several Google Drive accounts (MCP server and CLI). Every account
is read only unless its holder opts in to the write tier. Forked from multigmail
(https://github.com/r-spring/utilities/tree/main/multigmail). See README.md and docs/REFERENCE.md.

The write tier is deliberately narrow. Do not widen it unless the maintainer asks.

## Invariants
- READ ONLY BY DEFAULT. An account holds `drive.readonly` (`config.SCOPES`) unless its
  holder ran `multidrive auth add --write`, which stores `drive` (`config.WRITE_SCOPES`).
  `validate_scopes` and `AccountStore.add` refuse the write scope unless called with
  `allow_write=True`; only `cmd_auth_add` with `--write` does that. Never turn the write
  tier on for an account yourself: the sign in is the account holder's step.
- The write tier is derived from `Account.scopes`. Do not add a stored field for it:
  `store.py` loads records with `Account(**rec)`, so a new key crashes older servers.
- Delegated (service account) accounts never hold the write tier.
- THE WRITE SURFACE IS THREE REQUESTS: create a file, replace a file's content, replace
  text in a Google Doc. They are listed in `http.WRITE_RULES` with their method, exact
  URL, allowed query parameters and body shape. Never add a rule, client method or tool
  that deletes, trashes, shares, copies, moves or renames, changes permissions, or
  changes file metadata. `tests/test_read_only.py` and `tests/test_write.py` must keep
  passing; add a refusal test for anything you rule out.
- Every read goes through `DriveClient._get` / `_stream` (GET only, URL guard). Every
  write goes through `DriveClient._write`, which checks the allow-list and then
  `ensure_writable` (kill switch, OAuth account, write tier) before a token is minted.
- A write is never retried when its outcome is unknown (network failure, 5xx). It raises
  `WriteUncertain`. Only 429, throttling 403s and one 401 replay send a write again.
- The write tools refuse rather than guess: `drive_replace` needs the `modified` value
  the caller read and backs up the old content first; `drive_upload` never overwrites;
  `drive_doc_replace_text` needs the expected count.
- Raw `.post(` / `.patch(` calls exist only in `oauth.py`, and only to `config.TOKEN_URI`
  / `config.REVOKE_URI`. Writes are sent by `HttpClient.write_json`.
- Secrets never leave `store.py` / `crypto.py` / `client_config.py` in cleartext: no
  logging, no tool output. `auth show` prints the project number only. The write tools
  refuse local paths inside the state folders (except `downloads` and `backups`).
- Files holding secrets are written with `crypto.write_private`.
- Adding an account never reauthorizes existing ones.
- Per account failures degrade that account only; fan out tools collect `errors[]`.
- MCP tools return `{ok:false, code, message}`; they never raise.

## Conventions
- Tool and record keys stay terse (`uid`, `acct`, `mime`, `modified`, `link`).
- New env tunables go in `config.Settings`. Tests override them with `tune()` in
  `tests/test_aggregator.py` and `tests/test_write.py`, which patches both `aggregator`
  and `drive`.
- Rate limit 403s (`rateLimitExceeded`, `userRateLimitExceeded`) retry; permission 403s
  never do. `accessNotConfigured` maps to `drive_api_disabled`, or `docs_api_disabled`
  when it comes from docs.googleapis.com.

## Test
- `.venv\Scripts\python -m pytest -q -p no:cacheprovider --basetemp=<writable dir>`
  (the default temp parent can fail with WinError 5 in sandboxes). No network:
  `tests/conftest.py:FakeGoogle` fakes the token endpoint, Drive v3, the upload endpoint
  and Docs v1; extend it rather than mocking internals. It raises on any write other
  than the three allowed ones.
- `.venv\Scripts\ruff check src tests` must pass.
- The write paths are proven against the fake only. A change to them should be checked
  once against a scratch file in a real account before it is trusted.
