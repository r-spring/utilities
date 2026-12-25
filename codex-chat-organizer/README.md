<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/utilities"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

<p align="center">
  <img src="media/icon.png" width="96" height="96" alt="">
</p>

<h1 align="center">Codex Chats</h1>

<p align="center">
  Your Codex conversations in VS Code, grouped by project.
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=r-spring.codex-chat-organizer"><img src="https://vsmarketplacebadges.dev/version/r-spring.codex-chat-organizer.svg?label=VS%20Code%20Marketplace" alt="VS Code Marketplace version"></a>
  <a href="https://open-vsx.org/extension/r-spring/codex-chat-organizer"><img src="https://img.shields.io/open-vsx/v/r-spring/codex-chat-organizer?label=Open%20VSX" alt="Open VSX version"></a>
  <a href="https://github.com/r-spring/utilities/actions/workflows/codex-chat-organizer-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/r-spring/utilities/codex-chat-organizer-ci.yml?branch=main&label=tests" alt="Tests"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

![The Codex Chats sidebar: chats listed under their projects, with pinned chats first](media/preview.png)

*An illustration of the sidebar. Every project and chat name in it is made up.*

Codex Chats adds a sidebar to VS Code that lists your OpenAI Codex conversations by project, so the chats for the folder you have open are the first thing you see.

It is a companion to the official extension, not a replacement. It only reads Codex's history; a click opens the conversation in Codex's own editor.

Codex Chats is an independent project. It is not made by, or affiliated with, OpenAI.

## What it does

- **Groups chats by project.** It opens on the current workspace. The globe button shows every project; the folder button goes back.
- **Keeps task worktrees with their repository.** A chat started in `repo/.tool/wt/<task>` or `repo/.worktrees/<task>` is listed under `repo`, not under the task's ID.
- **Opens a chat in Codex.** Click a conversation and it opens in the official Codex editor.
- **Pins.** The pin icon keeps a chat at the top of its project.
- **Local names.** Right-click a chat to give it a name of your own. Codex's title is left as it is.
- **Filter and find.** The filter button searches titles, folders, branches and conversation IDs. **Codex Chats: Find Chat** is a keyboard picker for the same list.
- **Opens the project.** Each project has an **Open Project in New Window** button.
- **Works with WSL.** It follows the Codex extension's own WSL setting. See [Windows and WSL](#windows-and-wsl).

## Install

Search for **Codex Chats** in the Extensions view, or install it from a store page:

- [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=r-spring.codex-chat-organizer), for VS Code
- [Open VSX](https://open-vsx.org/extension/r-spring/codex-chat-organizer), for VSCodium, Cursor, Windsurf and other editors that use it

From a terminal:

```
code --install-extension r-spring.codex-chat-organizer
```

Each [release](https://github.com/r-spring/utilities/releases?q=codex-chat-organizer) also carries the `.vsix` file, for **Install from VSIX…**.

It needs VS Code 1.95 or later and the official [Codex extension](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt).

## Use

Open **Codex Chats** in the Activity Bar, or run **Codex Chats: Open Chat Organizer** from the Command Palette.

| Action | How |
| --- | --- |
| Open a chat in Codex | Click it |
| Pin or unpin a chat | The pin icon on its row |
| Give a chat a local name | Right-click, **Rename in Organizer** |
| Show every project | The globe button |
| Show only this workspace | The folder button |
| Filter the list | The filter button |
| Find a chat from the keyboard | **Codex Chats: Find Chat** |
| Open a project's folder | **Open Project in New Window** on its row |

Opening a chat from another project does not change your workspace. Use **Open Project in New Window** when you want that project's files as well.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `codexChats.codexHome` | empty | Absolute path to the Codex home folder. Empty follows the Codex extension. |
| `codexChats.includeOtherSources` | `false` | Also list chats started outside the IDE, such as the CLI and automation. Child-agent chats stay hidden. |
| `codexChats.showArchived` | `false` | Also list archived chats. Their archived state is not changed. |
| `codexChats.refreshSeconds` | `15` | How often the list refreshes while the sidebar is visible. `0` turns refreshing off. |

## Windows and WSL

The extension runs in the workspace extension host, so it reads the history that belongs to the window you are in:

- In a WSL remote window, it reads that Linux host's Codex home.
- In a Windows window with the Codex extension's WSL setting on, it finds the same default WSL home as the Codex extension.
- Otherwise it uses `CODEX_HOME`, or `.codex` in your user folder.

Only one history store is shown at a time. Windows and Linux stores are not merged, because the Codex extension may not be able to open a conversation from the other store. A Windows drive path and its WSL mount (`C:\work` and `/mnt/c/work`) count as the same project.

## What it reads, and what it leaves alone

- It reads chat metadata (title, folder, branch, date) from Codex's SQLite thread database, opened read-only. If the database cannot be read, it falls back to the first line of each session file and tells you so in the sidebar.
- It never reads whole transcripts, and never runs text from a chat.
- It never changes Codex's models, permissions, MCP servers, settings, sign-in, transcripts or archive state.
- Pins and local names are kept in the organizer's own VS Code storage.
- It sends nothing anywhere: no telemetry, no network calls, no runtime npm dependencies.

Opening a conversation hands it to the official extension, which then does what it normally does when a chat is opened.

## Compatibility

Codex does not publish an API for opening a conversation. Codex Chats uses the editor that the official extension declares (`chatgpt.conversationEditor`) and its `openai-codex://route/local/<conversation-id>` address. Before opening a chat it checks that the installed Codex extension still declares that editor, and shows an error if it does not. A later Codex release may need an update here.

| Codex extension | Status |
| --- | --- |
| 26.1204 | Checked by inspection: the editor, the route and the thread database columns are still in place. |
| 26.1007 | Opened real conversations in a live editor. See [the 0.1.0 verification notes](docs/verification-0.1.0.md). |

Cloud-only conversations are not in the local history, so they are not listed.

## Development

There is nothing to compile; the extension is plain JavaScript with no runtime dependencies.

```
npm test
```

The unit tests need Node 22.13 or later. CI runs them on Linux and Windows.

A release is made by GitHub Actions. Put a new `version` in `package.json` and a matching section in `CHANGELOG.md`, and push to `main`: the workflow tests, packages the `.vsix` and creates the GitHub release. The maintainer then uploads that same file to Open VSX and the VS Code Marketplace.

`scripts/test-windows.py` runs the integration tests in a real VS Code extension host on Windows, started from WSL, with its own profile and fixtures. Add `--live --workspace <folder>` to run against the installed Codex extension and your real history; it sends no prompt.

## License

[MIT](LICENSE)
