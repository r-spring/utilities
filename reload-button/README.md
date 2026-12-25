<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/utilities"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

# Reload Button

One button in the status bar that reloads the window.

![The Reload button in the status bar. An illustration, not a screenshot.](media/preview.png)

Reloading the window fixes a lot: an extension that needs a restart, a language server that stopped answering, a setting that did not take. The command for it is **Developer: Reload Window**, and typing that into the Command Palette every time gets old. This puts it one click away.

## What it does

- Adds **⟳ Reload** to the status bar.
- A click reloads the window you clicked in. Other windows are left alone.
- That is all. It reads no files, keeps no data and makes no network connections.

Reloading restarts the window's extensions, so its terminals and any debug session end. Open files come back, unsaved changes included, as long as VS Code's Hot Exit is on (it is by default).

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `reloadButton.side` | `left` | The side of the status bar the button sits on: `left` or `right`. |
| `reloadButton.showLabel` | `true` | Shows the word Reload beside the icon. Turn it off for the icon alone. |

A change takes effect at once. To hide the button for a while, right-click the status bar and untick **Reload Button**.

## Install

Search for **Reload Button** in the Extensions view, or get it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=r-spring.reload-button) or [Open VSX](https://open-vsx.org/extension/r-spring/reload-button).

It works in VS Code 1.95 or later and in editors built on it, such as VSCodium and Cursor. It also works in remote windows (SSH, WSL, dev containers).

To install a release by hand, download the `.vsix` file from the [releases page](https://github.com/r-spring/utilities/releases?q=reload-button) and run **Extensions: Install from VSIX...**.

## License

[MIT](LICENSE)
