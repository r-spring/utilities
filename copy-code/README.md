<p align="center">
<a href="https://robertspring.ca"><img src="https://img.shields.io/badge/robertspring.ca-5B5BD6?style=for-the-badge&logo=firefoxbrowser&logoColor=white" alt="My website: robertspring.ca"></a>
<a href="https://buymeacoffee.com/r.spring"><img src="https://img.shields.io/badge/Buy_me_a_beer-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a beer"></a>
<a href="https://ko-fi.com/rspring"><img src="https://img.shields.io/badge/Ko--fi-FF5E5B?style=for-the-badge&logo=kofi&logoColor=white" alt="Support me on Ko-fi"></a>
<a href="https://github.com/sponsors/r-spring"><img src="https://img.shields.io/badge/Sponsor_on_GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub"></a>
<a href="https://github.com/r-spring/utilities"><img src="https://img.shields.io/badge/Star_this_repo-24292F?style=for-the-badge&logo=github&logoColor=white" alt="Star this repo"></a>
</p>

<img src="media/icon.png" width="96" alt="Copy Code icon">

# Copy Code for Claude Code

Copy and run buttons under Claude Code's replies.

Claude Code writes commands, file names and IDs as inline code, the gold text in a reply. Copy Code puts a row of small buttons under each reply, one for every piece of inline code in it:

```
Claude:  Run `git status`, then open `notes.md`.

         [ ⧉ git status ] [ ▶ pwsh ]  [ ⧉ notes.md ]
```

- **⧉ copy** puts that exact text on the clipboard.
- **▶ run** appears beside a piece that is a command, and types it into your editor window's own terminal.

## What it does

- **A copy button for each piece of inline code.** The same text twice gets one button. Fenced code blocks are left alone: they already have a copy control.
- **A run button for each command.** A piece counts as a command when its first word is a known program (`git`, `gh`, `npm`, `python`, `docker`, `claude` and about 35 more), a PowerShell cmdlet such as `Get-ChildItem`, or a script path such as `./build.sh`. A file name, a commit ID or a plain word gets a copy button only.
- **The right terminal.** On Windows a command goes to PowerShell, or to Git Bash when it is a `.sh` script or a Bash program. On macOS and Linux it goes to the editor's default terminal. The terminal starts in your workspace folder and is reused, and it is an ordinary terminal, so a command that asks for a password works.
- **A stop before anything destructive.** `rm`, `Remove-Item`, `git reset --hard`, `git push --force` and the like are typed into the terminal but not run. You press Enter.

## Why it exists

It began in November 2026 with one request during a long working session: every time Claude showed a command or a file name, using it meant selecting gold text by hand, and it was easy to miss a character or pick up a stray space. The ask was "a copy to clipboard little button" on each piece.

Four days later most of what was being copied turned out to be commands on their way to a terminal, so the run buttons were added: one click, in the correct kind of terminal, with no copy and paste at all.

It was built inside another project, then moved to a repository of its own because it is useful in every project.

## Why it has two parts

This repository holds two small programs that work together:

| Part | What it is | What it does |
| --- | --- | --- |
| The mod | A Claude Code plugin (`.claude-plugin/`, `hooks/`) | Draws the buttons under Claude's replies and copies to the clipboard. |
| The extension | A VS Code extension (`extension.js`, `core.js`) | Types a command into the editor's terminal when a run button is pressed, and installs the mod for you. |

Claude Code draws its own replies, so only a mod can put buttons there. A mod cannot reach your editor's terminal, so the extension does that half. Copy buttons need only the mod. Run buttons need both.

## Install

You need Claude Code 2.1.275 or later.

1. Install **Copy Code for Claude Code** (`r-spring.copy-code-buttons`) from the Extensions view of VS Code, or from Open VSX in VSCodium, Cursor and other editors.
2. The extension offers to install the mod. Say yes, or run this yourself in a terminal:

   ```
   claude plugin install copy-code --marketplace r-spring/utilities
   ```

   In a Claude Code terminal session the same thing is:

   ```
   /plugin install copy-code --marketplace r-spring/utilities
   ```

   Answer `y` to add the marketplace, then pick a scope.
3. Start a new Claude Code session.

To get copy buttons alone, with no editor extension, do step 2 only.

## How a run button stays safe

A run button opens a link (`vscode://r-spring.copy-code-buttons/run?...`) that the extension answers. Any web page can open a link like that, so the extension checks three things before it types anything:

- **A secret.** The extension keeps a random token in `.copy-code/bridge.json` in your home folder. The mod reads it and puts it in each link. A link without it is refused, and only a program on your computer can read that file.
- **One line.** A command that holds a line break is refused, so a link cannot smuggle in a second command.
- **Exact text.** The command travels base64url-encoded, so no quoting or escaping can change it on the way.

The first time, your editor also asks whether the extension may open the link.

## Options

The mod, set when you install it or later with `/plugin`:

- **More programs that get a run button**: your own command-line programs, separated by spaces.
- **Programs that run in Git Bash (Windows)**: programs that need Bash instead of PowerShell.

The extension, in your editor's settings:

- `copyCode.powershellPath`: the PowerShell to use. Empty means PowerShell 7 when it is installed, otherwise Windows PowerShell.
- `copyCode.bashPath`: the Bash to use. Empty means Git Bash on Windows, otherwise `bash` on your PATH.

The command **Copy Code: Install the Claude Code Mod** runs the install line again.

## What it touches on your computer

- It sends nothing over the network.
- The extension writes `.copy-code/bridge.json` in your home folder: the token, the name of your editor's link scheme, and the extension's id.
- The extension reads Claude Code's `settings.json` and `plugins/installed_plugins.json` only to see whether the mod is already there, so it does not offer to install it twice.
- Where a surface has no clipboard of its own, the mod copies with the operating system's tool: PowerShell `Set-Clipboard`, `pbcopy`, `wl-copy` or `xclip`.

## Limits

- Run buttons work when Claude Code and the editor are on the same computer. In a remote, container or WSL session you get copy buttons only.
- The buttons sit under the reply, not inside the sentence: Claude Code draws a reply as one block.
- With two editors installed (say VS Code and Cursor), run buttons go to the one you started last.

## Develop

- Load the mod from a folder: `claude --plugin-dir <this folder>`, or name the folder in `CLAUDE_CODE_PLUGIN_DIRS`.
- Check the mod: `claude plugin validate .` and `claude plugin test .`
- Check the extension's link handling: `node test.js`
- Release: raise `version` in both `package.json` and `.claude-plugin/plugin.json`, add a `## <version>` section to `CHANGELOG.md`, and push to `main`. The Release workflow builds the VSIX and the GitHub release. The mod needs no build: Claude Code installs it from this repository.

## License

MIT. Copy Code is an independent project and is not made or endorsed by Anthropic.
