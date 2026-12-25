# Changelog

## 0.8.1 - 2026-12-25

- **Switch Project moves the bill too.** Some Google APIs, such as Cloud Translation, bill the project that your saved sign-in names. After a project switch that was still the old one. Now it changes with the project: for the whole machine or, in `workspace` mode, for that window.
- If Google does not let your account bill the new project, you are told, and the saved sign-in names no project rather than the wrong one.
- If the two differ, for example because you changed the project in a terminal, the tooltip of the project in the status bar says so. Choose the project again to bring them together.
- A sign-in can no longer save one profile's project for another, or the project of a single window for all of them.

## 0.8.0 - 2026-12-24

- **Rename, copy and delete a profile** with the buttons on its row in the Accounts view, or with **GCP: Rename Profile...**, **GCP: Copy Profile...** and **GCP: Delete Profile...**.
- A rename takes everything along: the gcloud configuration, the saved application credentials, the entry in your settings and what the window remembers.
- A copy is for another project on the same account. There is nothing to sign in to, and Google counts your programs' API calls to the project you choose, not to the first one.
- Deleting a profile asks first and leaves its account signed in. If it is the active one, another profile takes over.
- In `workspace` mode, a window whose profile was renamed or deleted elsewhere now says so, and names the profile it uses instead.

## 0.7.0 - 2026-12-24

- **Add an account without the terminal.** Press **+** on the Accounts view, choose **Add account…** when you switch, or run **GCP: Add Account...**. Give it a name, sign in on Google's page and choose a project; it is then ready for `gcloud` and for your code. It used to take three `gcloud` commands and another sign-in.
- If the sign-in is not finished, nothing is left behind. If you sign in to an account that is already here, you are asked before it gets a second profile.
- A profile that was kept without an account can be used again: add an account under the same name.
- When there is no account yet, the Accounts view offers to add one, and the first one becomes the active profile.
- The README now says in plain words what this is for, and shows it. Everything else moved to [the manual](https://github.com/r-spring/vscode-gcp-account-switcher/blob/main/MANUAL.md).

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
