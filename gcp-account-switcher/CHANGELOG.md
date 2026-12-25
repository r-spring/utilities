# Changelog

## 0.6.1 - 2026-12-24

- The VS Code Marketplace badge on the store page works again. The service that drew it had retired it, which made the page say "retired badge". The extension itself is unchanged.

## 0.6.0 - 2026-12-24

- **Sign out of an account** from its row in the Accounts view, or with **GCP: Sign Out...**. This ends its gcloud sign-in and deletes the application credentials saved for its profiles. The profiles stay, so signing in again brings everything back.
- **Remove an account** the same way, or with **GCP: Remove Account...**. This signs it out and takes it off the list. You choose whether its gcloud configurations are kept without an account or deleted. If the account was active, another profile takes over.
- Both ask first, and change nothing if Google cannot be reached.
- An account with no sign-in on this computer now shows as **Signed out** and no longer brings up the "sign-in is needed" warning.
- A sign-out, a removal or a check in one window now shows in every open window.
- First release on the VS Code Marketplace and Open VSX, with an icon.

## 0.5.1 - 2026-10-31

- One window checks the accounts and the others reuse its result for 15 minutes. Each window used to run its own dozen `gcloud` calls.

## 0.5.0 - 2026-10-31

- The Accounts view: whether each account's gcloud sign-in and application credentials still work, and a guided repair for the ones that do not.

## 0.4.2 - 2026-10-31

- Fixed `gcloud` running dozens of times when several windows were open. Reading a configuration file no longer counts as a change to it.

## 0.4.1 - 2026-10-03

- Deleted API keys are hidden in the Resources view.

## 0.4.0 - 2026-10-03

- Profiles in the status bar with saved application credentials for each, project switching, and the Resources view.
