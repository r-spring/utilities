# Changelog

## 0.2.3 - 2026-12-24

- The VS Code Marketplace badge on the store page works again. The service that drew it had retired it, which made the page say "retired badge". The extension itself is unchanged.

## 0.2.2 - 2026-12-10

- Chats started in a task worktree are listed under their repository. A folder such as `shop/.agents/wt/25adaf` used to appear as a project named `25adaf`; it is now part of `shop`. This covers `<repo>/.<tool>/wt`, `worktrees` and `tmp` folders, and `<repo>/.worktrees`.
- A window opened on a task worktree shows the whole repository's chats as the current project.
- A Windows long path (`\\?\C:\...`) and its plain form are now the same project.

## 0.2.1 - 2026-12-10

- Published to the VS Code Marketplace and Open VSX, under the publisher `r-spring`. The extension's ID is now `r-spring.codex-chat-organizer`. If you installed 0.2.0 or earlier from a `.vsix` file, uninstall that copy; pins and local names made in it do not carry over.
- A new version on `main` now makes its own GitHub release, with a `SHA256SUMS` file beside the `.vsix`.

## 0.2.0 - 2026-12-10

- Checked against OpenAI Codex extension 26.1204: the conversation editor, the `/local/<id>` route and the thread database columns the organizer uses are all still in place.
- Opening a chat is quicker. The check that Codex still has its conversation editor now reads the Codex extension's manifest; it used to read the whole 3.5 MB bundle on every click.
- The extension has an icon.
- Releases are built and published by GitHub Actions from a version tag.
- The integration test launcher takes `--code` and `--workspace` in place of fixed paths.

## 0.1.0 - 2026-10-13

- First version: a sidebar that groups Codex conversations by project, with pins, local names, a filter, a find picker and **Open Project in New Window**.
- Reads Codex's thread database read-only, on Windows, Linux and WSL, with a fallback to session headers.
