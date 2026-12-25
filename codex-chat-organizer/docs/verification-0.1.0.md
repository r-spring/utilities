# Verification — 2026-10-13

Version 0.1.0 is installed in both native Windows VS Code and the Ubuntu VS Code Server. Installed JavaScript and the WSL metadata helper match the packaged source by SHA-256.

- Seven Node tests passed: Windows/WSL path identity and directory boundaries; source/archive/child-agent filtering; project grouping and local pins/names; conversation ID validation; live SQLite WAL reads; fallback metadata parsing and archive moves; WSL database path parsing.
- Six fixture checks passed in a real Windows VS Code extension host: workspace filtering, all-project grouping, pin/name tree rendering, workspace-root change handling, unchanged Codex title records, and sidebar opening.
- Three live checks passed in Windows VS Code 1.141.1 (Node 24.21.0), using the installed official Codex extension 26.1007.21434: discovery of the active Ubuntu history, opening a real saved conversation in Codex's custom editor, and opening the organizer sidebar. The live metadata mode was `WSL thread database`, with no fallback warnings. The official conversation tab received a title.
- No prompt was sent during the live navigation check. Chat execution, model selection, permissions, MCP configuration and approval workflows remain owned by the official extension and were not retested by this organizer's suite.

The Windows extension host cannot reliably use SQLite's WAL locking directly on a WSL UNC file. Version 0.1.0 queries metadata through Python's standard SQLite library inside the selected WSL distribution, in read-only mode. Direct WSL extension hosts use Node SQLite. Header-only fallback remains available and is explicitly indicated in the view.

The navigation adapter uses an internal Codex custom-editor route, not a published OpenAI extension API. Future Codex releases may require an adapter update. Cloud-only conversations are outside the local-history catalog. Opening another project's chat does not replace the VS Code workspace; the project action opens its folder in a new window when that is desired.

Raw test reports are retained in the ignored `.test-artifacts` directory. The early test-launch failures were caused by a pending VS Code update lock; after the user restarted VS Code, the native tests completed successfully.
