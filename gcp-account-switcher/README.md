<p align="center">
  <img src="media/icon.png" width="96" height="96" alt="">
</p>

<h1 align="center">GCP Account Switcher</h1>

<p align="center">
  Switch Google Cloud accounts and projects in one click, without signing in again.
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=r-spring.gcp-account-switcher"><img src="https://vsmarketplacebadges.dev/version/r-spring.gcp-account-switcher.svg?label=VS%20Code%20Marketplace" alt="VS Code Marketplace version"></a>
  <a href="https://open-vsx.org/extension/r-spring/gcp-account-switcher"><img src="https://img.shields.io/open-vsx/v/r-spring/gcp-account-switcher?label=Open%20VSX" alt="Open VSX version"></a>
  <a href="https://github.com/r-spring/vscode-gcp-account-switcher/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/r-spring/vscode-gcp-account-switcher/test.yml?branch=main&label=tests" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

![The GCP sidebar in VS Code: three accounts with their sign-in state above the resources of the active project, and the active profile and project in the status bar](media/preview.png)

*The extension in VS Code. Every account, project and resource in the picture is made up.*

If you work with more than one Google Cloud account, `gcloud` switches quickly but your code does not. gcloud keeps a single file of [Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials) (ADC), the sign-in that Python, Terraform and the client libraries use, so changing account means another trip through the browser.

GCP Account Switcher keeps one saved ADC file for each account and points your terminals at the right one. Sign in to each account once; after that a switch is one click, for `gcloud` and for your code.

It is an independent project. It is not made by, or affiliated with, Google.

## What it does

- **Switches account and project from the status bar.** The gcloud configuration and the application credentials change together.
- **Adds accounts without the terminal.** Give the account a name, sign in on Google's page and choose a project.
- **Shows which accounts still work.** The Accounts view tests each account's gcloud sign-in and its application credentials, separately.
- **Repairs expired sign-ins.** It walks you through only the accounts that need it, one browser sign-in at a time, and checks that you picked the right account before it replaces any saved credentials.
- **Signs out of accounts and removes them.** See [Sign out or remove an account](#sign-out-or-remove-an-account).
- **Lists what is in the project.** The Resources view shows everything in the active project, from Cloud Run services to secrets, with links to the Cloud Console.
- **Keeps up with changes made elsewhere.** A switch in a terminal or in another window shows up by itself.

## Install

Search for **GCP Account Switcher** in the Extensions view, or install it from a store page:

- [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=r-spring.gcp-account-switcher), for VS Code
- [Open VSX](https://open-vsx.org/extension/r-spring/gcp-account-switcher), for VSCodium, Cursor, Windsurf and other editors that use it

From a terminal:

```
code --install-extension r-spring.gcp-account-switcher
```

It needs VS Code 1.90 or later and the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) (`gcloud`). It runs on Windows, macOS and Linux. In an SSH, WSL or Dev Container window it runs on that machine and uses that machine's `gcloud`.

## Set up your accounts

Open the cloud icon in the Activity Bar and press **+** on the Accounts view:

1. Give the account a short name, such as `work`.
2. Sign in to it on Google's page, in your browser.
3. Choose its project, or press Escape to choose one later.

It is then ready for `gcloud` and for your code. Do the same for each account you use, or twice for one account that needs two projects. If you do not finish the sign-in, nothing is left behind.

Each name is a *profile*: a gcloud configuration (an account, a project and their settings) with its saved application credentials. Configurations that you made with `gcloud config configurations create` appear by themselves. If one is marked **Sign in needed**, it has no application credentials yet: click it once and finish the browser sign-in.

## Use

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
| Open a resource in the Cloud Console | Click it in the Resources view |

Everything is in the Command Palette too, under **GCP**. Switching can have its own keys:

```jsonc
{ "key": "ctrl+alt+g w", "command": "gcpAccountSwitcher.switch", "args": "work" },
{ "key": "ctrl+alt+g p", "command": "gcpAccountSwitcher.switchProject", "args": "my-project" }
```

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
- It sets `GOOGLE_APPLICATION_CREDENTIALS` in new VS Code terminals. In `workspace` mode it also sets `CLOUDSDK_ACTIVE_CONFIG_NAME`, and `CLOUDSDK_CORE_PROJECT` after a project switch.
- It shares its last account check with your other windows through `~/.config/gcp-account-switcher`. That folder holds account addresses and results, never tokens.
- Apart from what `gcloud` does, it makes one request of its own: it asks Google whose application credentials it is about to trust. There is no telemetry.

## Good to know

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

GitHub Actions runs both on Linux, macOS and Windows. A new `version` in `package.json`, with a matching section in `CHANGELOG.md`, makes a release when it reaches `main`. The **Preview** workflow retakes the picture above.

See the [changelog](https://github.com/r-spring/vscode-gcp-account-switcher/blob/main/CHANGELOG.md) for what is new and the [roadmap](https://github.com/r-spring/vscode-gcp-account-switcher/blob/main/ROADMAP.md) for what is next. Ideas and bug reports are welcome as [issues](https://github.com/r-spring/vscode-gcp-account-switcher/issues).

## License

[MIT](LICENSE)
