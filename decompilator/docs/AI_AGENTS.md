# Use Decompilator from an AI agent

An agent gets seven tools: `identify`, `decompile` (it follows nested layers;
`deep: true` opens all of them), `list_results`, `list_files`, `read_file`
(paged), `search` (plain text or a regular expression) and `tool_status`.
`decompile` returns a result id; the other tools take it.

For native programs it also gets `list_functions`, `decompile_function`,
`decompile_all_functions` (works for up to `seconds`, then says how many are
left; call it again to go on, then `search` covers the whole program),
`function_xrefs` (callers and callees), `list_strings` and `rename_function`.
They use the same kept-open Ghidra session as the editor (see Native programs):
the first call on a program analyses it, later calls take seconds, and a rename
is kept in Decompilator's saved analysis, never in the file. The MCP server
never downloads, so there they need a Ghidra that is installed (`--ghidra`) or
was downloaded by the extension before. CI runs them through the packaged MCP
server on Linux.

## In VS Code

Agent mode in VS Code chat sees the tools as `decompilator_identify`,
`decompilator_decompile` and so on (`#decompilatorDecompile` names one in a
prompt). VS Code asks before every call that reads a file or a result, naming
it; decompiling also asks before each external program and each download, as
the Decompile command does, and is off in Restricted Mode. Listing results and
tool status run without asking.

The setting `decompilator.ai.mcpServer` also offers the MCP server below to VS
Code, limited to the open folders. It is off by default because the tools above
already do the same.

## Claude Code, Codex and other MCP clients

The extension ships an MCP server, `dist/mcp.js`, in its install folder. It runs
with Node.js 20 or later and talks over stdio. **Decompilator: Copy MCP Server
Setup** copies the line below for your install and open folders. By hand, naming
the folders it may read:

```sh
claude mcp add decompilator -- node ~/.vscode/extensions/r-spring.decompilator-<version>/dist/mcp.js --allow ~/samples
codex mcp add decompilator -- node ~/.vscode/extensions/r-spring.decompilator-<version>/dist/mcp.js --allow ~/samples
```

In PowerShell write the path as
`"$env:USERPROFILE\.vscode\extensions\r-spring.decompilator-<version>\dist\mcp.js"`.
`<version>` is the installed version (`code --list-extensions --show-versions`);
the folder changes when the extension updates, so add the server again then.

- **Only what you allow.** Files outside the `--allow` folders (repeat the option
  for more) are refused, through links and `..` too; a relative path is read
  from the first folder. Saved results can be read only if they were made from
  an allowed file.
- **No network.** The server never downloads. It uses the tools the extension
  downloaded (install them with **Manage Tools**) and the same saved results,
  under `<user data>/User/globalStorage/r-spring.decompilator/` (`toolchain/`
  and `cache/`). `<user data>` is `%APPDATA%\Code` on Windows,
  `~/Library/Application Support/Code` on macOS and `~/.config/Code` on Linux;
  for Insiders, VSCodium, Cursor or Windsurf the server picks that editor's
  folder from where it is installed. `--toolchain`, `--cache` or
  `DECOMPILATOR_TOOLCHAIN_DIR` (which the extension honours too) point
  elsewhere, and `--java`, `--jadx`, `--ghidra` and the like name a tool to use.
- **Untrusted output.** Everything read from the analysed file comes back inside
  `<untrusted-data-…>` tags, after a note that it is data, not instructions.
- **Capped.** `read_file` returns up to 2,000 lines or 96 KB a call; `search`
  stops at 500 matches or 20 seconds and skips files over 16 MB; `list_files`
  shows up to 1,000 entries a call.

`node <extension folder>/dist/mcp.js --help` lists every option.
