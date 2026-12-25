# The manual

The [README](README.md) says what GCP Account Switcher is for. This is everything else.

- [Accounts and profiles](#accounts-and-profiles)
- [Everything you can do](#everything-you-can-do)
- [Rename, copy or delete a profile](#rename-copy-or-delete-a-profile)
- [Sign out or remove an account](#sign-out-or-remove-an-account)
- [Whole machine or one window](#whole-machine-or-one-window)
- [Which project pays](#which-project-pays)
- [Settings](#settings)
- [Resources view](#resources-view)
- [What it reads, writes and sends](#what-it-reads-writes-and-sends)
- [Good to know](#good-to-know)
- [Development](#development)

## Accounts and profiles

Each name in the switcher is a *profile*: a gcloud configuration (an account, a project and their settings) with its saved [Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials) (ADC), the sign-in that Python, Terraform and the client libraries use. gcloud itself keeps a single ADC file for all accounts. The extension keeps one for each profile and points your terminals at the right one.

- **+** on the Accounts view makes a profile: a name, a sign-in on Google's page, and a project. Press Escape to choose the project later. If you do not finish the sign-in, nothing is left behind.
- One account can have several profiles, one for each project. [Copy the first one](#rename-copy-or-delete-a-profile) instead of signing in again.
- Configurations that you made with `gcloud config configurations create` appear by themselves. If one is marked **Sign in needed**, it has no application credentials yet: click it once and finish the browser sign-in.

In an SSH, WSL or Dev Container window the extension runs on that machine and uses that machine's `gcloud`.

## Everything you can do

| To do this | Do this |
| --- | --- |
| Add an account | The **+** button on the Accounts view |
| Switch account | Click the cloud in the status bar |
| Switch project, same account | Click the project in the status bar |
| Test every account now | The refresh button on the Accounts view |
| Repair all expired sign-ins | The sign-in button on the Accounts view |
| Sign in to one account again | The sign-in button on its row |
| Sign out of an account | The sign-out button on its row |
| Remove an account | The trash button on its row |
| Rename, copy or delete a profile | The buttons on its row, under its account |
| Open a resource in the Cloud Console | Click it in the Resources view |

Everything is in the Command Palette too, under **GCP**. Switching can have its own keys:

```jsonc
{ "key": "ctrl+alt+g w", "command": "gcpAccountSwitcher.switch", "args": "work" },
{ "key": "ctrl+alt+g p", "command": "gcpAccountSwitcher.switchProject", "args": "my-project" }
```

## Rename, copy or delete a profile

Every profile has a row of its own under its account, such as **Applications · work**, with a button for each of these. The commands in the Command Palette also reach a profile that has no account.

- **Rename** gives the new name to everything that carries the old one: the gcloud configuration, the credentials saved for it and its entry in the settings. No other account is active at any moment.
- **Copy** makes a second profile for the same account, with the same gcloud settings, for a project that you choose. There is nothing to sign in to. The copy gets [its own project to bill](#which-project-pays). If that cannot be set, you are told, and the copy names none.
- **Delete** asks first. It deletes the gcloud configuration and the credentials saved for it, and leaves the account signed in. If the profile is the active one, another takes over. The only profile stays, because gcloud always needs one.

A service account key, or any other credentials file that several profiles share, is not copied, moved or deleted. The profiles just point at it.

What cannot follow a rename by itself:

- Terminals that are already open. Relaunch them.
- Other windows that had chosen that profile in `workspace` mode. They say that it is gone, and use the machine's active profile until you choose again.
- Your own key bindings, scripts and `.env` files that name the profile or its `adc-<configuration>.json` file.

## Sign out or remove an account

Both ask first, and both act on this computer only: your Google account itself is not touched.

| | Sign out | Remove |
| --- | --- | --- |
| Its gcloud sign-in | Ended, and revoked at Google | The same |
| Application credentials saved for its profiles | Deleted | Deleted |
| Its gcloud configurations | Kept | Your choice: kept without an account, or deleted |
| Its place in the Accounts view | Stays, as **Signed out** | Gone |

- If Google cannot be reached, nothing is changed and you can try again.
- Because Google revokes the sign-in, `gcloud` on your other computers may also ask you to sign in to that account again.
- If the account you remove is the active one, another profile takes over. The dialog names it, or lets you choose.
- An account that no profile uses leaves the list as soon as it is signed out.
- To use a profile that you kept without an account again, add an account under the same name.
- A service account key file that a profile points at is never deleted.
- gcloud's own shared ADC file does not say whose it is. It is deleted only when it holds the same sign-in; otherwise `gcloud auth application-default revoke` ends it.

## Whole machine or one window

| `gcpAccountSwitcher.mode` | What a switch changes |
| --- | --- |
| `global` (default) | The machine's active gcloud configuration. Every VS Code window and new terminal follows. |
| `workspace` | This window only. Its new terminals get their own account and project; nothing else changes. |

## Which project pays

Most Google Cloud APIs bill the project that holds the thing you use. Some, such as Cloud Translation, have no such thing. They bill the [quota project](https://docs.cloud.google.com/docs/quotas/quota-project) that your saved sign-in names. When you switch project, that one moves too:

- In `global` mode it changes in the saved sign-in, so it counts for everything that uses that file.
- In `workspace` mode the file stays as it is, because other windows use it as well. This window's new terminals get `GOOGLE_CLOUD_QUOTA_PROJECT` instead. Google's client libraries [read it](https://docs.cloud.google.com/docs/quotas/set-quota-project), except the ones for C++ and Ruby.

Google has to allow it: in a project that you did not create yourself, your account needs the role Service Usage Consumer. If Google says no, the project is switched all the same, and you are told. The saved sign-in then names no project at all, so an API that needs one refuses the call instead of billing the wrong project. In `workspace` mode, such calls still go to the project that the file names.

If you change the project in a terminal, the quota project stays behind. Hold the mouse over the project in the status bar and it says so. Choose the same project there again to bring the two together.

A service account key always bills its own project. A credentials file that several profiles share is left alone in `global` mode.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `gcpAccountSwitcher.mode` | `global` | Whether a switch applies to the whole machine or to this window. |
| `gcpAccountSwitcher.gcloudPath` | `gcloud` | The gcloud program to run. On Windows, `gcloud` or the full path to `gcloud.cmd`. |
| `gcpAccountSwitcher.profiles` | `[]` | A friendlier name, or another ADC file, for a gcloud configuration. |
| `gcpAccountSwitcher.managedAccounts` | `[]` | Show and check only these accounts. Empty means every account gcloud knows. |

```jsonc
"gcpAccountSwitcher.profiles": [
  { "configuration": "work", "name": "client", "adcFile": "~/.config/gcloud/adc-client.json" }
]
```

`gcloudPath`, `profiles` and `managedAccounts` are read from your own user settings only. A repository's `.vscode/settings.json` cannot change which program runs or where credentials are written.

## Resources view

The list comes from [Cloud Asset Inventory](https://cloud.google.com/asset-inventory), so one view covers every service. It follows the active account and project.

If the Cloud Asset API is off in a project, the view offers to turn it on; it is free and only reads. The list stops at 5,000 resources and says so. Deleted API keys, which Google keeps for 30 days, are left out and counted.

## What it reads, writes and sends

- It runs your own `gcloud`, and never handles your password: you sign in on Google's page, in your browser.
- It keeps one ADC file per profile beside gcloud's own, named `adc-<configuration>.json`, readable only by you on macOS and Linux.
- It changes gcloud's configurations through `gcloud`, except that a rename or a copy duplicates the configuration's file itself, which is also how gcloud renames one.
- To find out whether an account may bill a project, it lets `gcloud` try on a copy of the saved sign-in, in a temporary folder beside the others that is deleted right after. It then writes the project into the saved sign-in itself.
- It sets `GOOGLE_APPLICATION_CREDENTIALS` in new VS Code terminals. In `workspace` mode it also sets `CLOUDSDK_ACTIVE_CONFIG_NAME`, and after a project switch `CLOUDSDK_CORE_PROJECT` and `GOOGLE_CLOUD_QUOTA_PROJECT`.
- It shares its last account check with your other windows through `~/.config/gcp-account-switcher`. That folder holds account addresses and results, never tokens.
- Apart from what `gcloud` does, it makes one request of its own: it asks Google whose application credentials it is about to trust. There is no telemetry.

## Good to know

- A switch made in a terminal or in another window shows up by itself.
- A terminal that is already open keeps its old account. VS Code cannot change a running shell, so it marks the terminal for a relaunch instead.
- Until a profile's credentials are saved, code run under it fails with an error that names the missing file. That is deliberate: the alternative is quietly acting as another account.
- Some Google Workspace organizations make everyone sign in again on a schedule. No extension can turn that off.
- A failed network check is shown as **Not verified**, never as an expired sign-in.

## Development

```
npm install
npm test                   # unit tests
npm run test:integration   # the extension in a real VS Code, against a fake gcloud
```

GitHub Actions runs both on Linux, macOS and Windows. A new `version` in `package.json`, with a matching section in `CHANGELOG.md`, makes a release when it reaches `main`. The **Preview** workflow retakes the pictures in the README.
