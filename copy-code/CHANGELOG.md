# Changelog

## 1.0.0

- First public release, as a Claude Code mod and an editor extension that work together.
- A copy button under each of Claude's replies for every piece of inline code in it.
- A run button beside each piece that is a command. It types the command into the editor window's own terminal: PowerShell or Git Bash on Windows, the default terminal on macOS and Linux.
- A destructive command (`rm`, `Remove-Item`, `git reset --hard`, `git push --force` and the like) is typed but waits for your Enter.
- The extension runs a command only from a link that carries a secret kept on your computer, so a link on a web page cannot run anything.
- Mod options for your own programs: which get a run button, and which need Git Bash.
- Extension settings for the PowerShell and Bash to use.
