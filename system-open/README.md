<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/utilities"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

# System Open

A small VS Code extension that opens PDFs, Office files, video and audio in your computer's default program (for example Acrobat or the Windows video app) instead of a VS Code tab.

## Why

We wanted these files to open in the programs we already use. Other extensions didn't do this for us. This one turned out to be a simple solution.

## How it works

- It watches VS Code's tabs. When a tab opens for a local file of a listed type, it closes the tab and opens the file in the system's default program.
- That works however the file was opened: from the Explorer, Quick Open, `code file.pdf`, or a link in the Claude panel.
- Windows uses `start`, macOS uses `open`, Linux uses `xdg-open`.
- Tabs that were already open when VS Code starts are left alone.
- If VS Code can't start the opener (`start`, `open` or `xdg-open`), the tab stays open and the reason is logged to the **System Open** output channel.

## Open With (Windows)

Right-click a file in the Explorer or on an editor tab and choose **Open With (Windows)...**. You get Windows' own "How do you want to open this file?" chooser, so you can pick any program.

## Settings

- `systemOpen.enabled` (default `true`): turn the tab handling on or off.
- `systemOpen.extensions`: file types to send out, without the dot. Empty means the built-in list: PDF, Office, common video and audio. Images, SVG and CSV are not in that list, so they stay in VS Code. Any list you set replaces the built-in list, so include every type you want, such as `pdf` and `mp4`.

To send one file out once, whatever its type, right-click it and choose **System Open: Open in System App**.

## Install

Search for **System Open** in the Extensions view, or get it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=r-spring.system-open) or [Open VSX](https://open-vsx.org/extension/r-spring/system-open).

It works in VS Code 1.95 or later and in editors built on it, such as VSCodium and Cursor. It handles files on your own computer, not files in remote windows (SSH, WSL, dev containers).

To install a release by hand, download the `.vsix` file from the [releases page](https://github.com/r-spring/utilities/releases?q=system-open) and run **Extensions: Install from VSIX...**.

## License

MIT. See [LICENSE](LICENSE).
