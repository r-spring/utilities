# Research: Reverse Engineer Anything (REA) → Ideas for Decompilator

**Researched:** 2026-12-27  
**Target studied:** [`morluto/rea`](https://github.com/morluto/rea) (`rea-agents`, `rea.tools`, MIT)  
**Baseline compared against:** Decompilator v0.6.0 (`decompilator/`)

---

## 1. Executive Comparison: How REA and Decompilator Differ

The two projects solve adjacent problems from opposite starting points and are highly complementary:

| Dimension | Decompilator (v0.6.0) | REA (`morluto/rea`) |
| --- | --- | --- |
| **Primary surface** | VS Code extension + Explorer tree + local MCP server | AI-agent-first MCP server + CLI + client plugins (Claude Code, Codex, Cursor) |
| **Setup & OS focus** | **Windows-first, zero-setup** — auto-downloads SHA-256-pinned tools (JDK, Ghidra, JADX, Vineflower, ILSpy, 7-Zip, innounp, lessmsi, pycdc, WABT, etc.) | Bring-your-own engines (Linux/macOS primary; Windows Ghidra is still experimental/read-only) |
| **Execution model** | **Strictly static** ("the file you open is never run", except QuickJS-WASM string decoding) | Static **plus** live runtime observation (Frida, GDB/pwndbg, LLDB, CDP/Electron, mitmproxy, Android ADB, RL environments) |
| **Recursive unpacking** | Built-in `Decompile Deeply` layer pipeline with SHA-256 dedup & bomb limits | Artifact graph + targeted extraction via `inspect_artifact` |
| **Native decompilation** | Persistent Ghidra bridge (`DecompilatorBridge.java`) with 7 commands (`info`, `functions`, `decompile`, `xrefs`, `strings`, `rename`, `export`) | Multi-provider (Ghidra, IDA Pro, Hopper, Binary Ninja, Cutter/Rizin, Kuna) with ~40+ Ghidra bridge ops including types, comments, bytes, assembly, CFG, and NativeAOT |
| **MCP / Agent ergonomics** | 12 clean tools (`identify`, `decompile`, `list_results`, `list_files`, `read_file`, `search`, `tool_status`, + 5 native tools); fixed truncation caps; no MCP prompts | Content-addressed retained Evidence, automatic 32 KiB agent-budget summarization with paged drill-down (`inspect_analysis_view`), structured JSON (`structuredContent`), typed errors with recovery calls, and 6 built-in MCP Prompts |
| **Static format depth** | Excels at Windows installers (NSIS, Inno, MSI), AutoIt, .NET de4dot, PyInstaller/py2exe, Hermes, Unity IL2CPP, Flash, Lua/LuaJIT, EVM | Excels at modern JS standalone runtimes (Bun, Deno, Node SEA, V8 code cache, Electron fuses), JS/Electron semantic graphs, AI model files (GGUF/safetensors/static pickle), Qt `.rcc`, Godot `.pck`, .NET BAML/resources/Protobuf/NativeAOT, binary hardening/certs, firmware/ROMs |

**Bottom line:** Decompilator already wins on **UX, zero-setup Windows reliability, recursive layer unpacking, and strict static safety**. REA's best innovations are in **agent-friendly MCP architecture, deeper interactive Ghidra capabilities, semantic JS/Electron analysis, binary diffing, and zero-dependency static parsers** — and because REA is MIT-licensed TypeScript/Java, both its ideas and selected pure-TS/Java techniques can be adopted directly.

---

## 2. Highest-Impact Ideas to Adopt (Ranked by ROI)

### Priority 1: Upgrade the Ghidra Bridge & Native AI Tools

Decompilator already has the hardest infrastructure piece solved: a persistent, token-authenticated stdin/stdout Ghidra session (`scripts/ghidra/DecompilatorBridge.java`, `src/core/ai/nativeTools.ts`). Expanding it with REA's patterns multiplies what both humans and AI agents can do with native binaries:

1. **Composite `analyze_function` Dossier Tool**
   - *REA idea:* One call returns function metadata, decompiled C, disassembly, callers/callees, referenced strings, referenced globals/data, and basic-block CFG — instead of forcing an agent into 4–5 separate tool calls per function.
   - *For Decompilator:* Add a `function_dossier` (or extend `decompile_function` with an optional `include` set: `["code", "asm", "xrefs", "strings", "globals"]`). Cuts agent latency and token churn dramatically.

2. **Types, Prototypes, Batch Renaming & Comments in the Saved Ghidra DB**
   - *REA idea:* `ReaGhidraBridge.java` supports `define_native_data_types` (parsing C `struct`/`enum`/`union`/`typedef` via Ghidra's `CParser`), `annotate_native_function` (signature/prototype + comments), `set_addresses_names` (batch rename), and `checkpoint_program`.
   - *For Decompilator:* Today Decompilator only has `rename_function`. Letting an agent (or user) define a struct or fix a function prototype in the cached Ghidra project immediately fixes broken pointer arithmetic (`*(int *)(param_1 + 0x18)` → `ctx->state`) in every subsequent decompilation, while still never touching the original binary on disk.

3. **Low-Level Native Primitives (`read_bytes`, `search_bytes`, `list_segments`, assembly)**
   - *REA idea:* Expose `read_bytes`, `search_bytes` (hex/wildcard signatures), `read_function_instructions` (assembly), `list_segments`, and `address_to_file_offset`.
   - *For Decompilator:* Critical when Ghidra's decompiler fails, times out, or drops inline assembly / crypto constants / lookup tables.

4. **Pre-Analysis Ghidra Helper Scripts (Direct MIT Reference in `morluto/rea/bridge/`)**
   - **`.NET NativeAOT` metadata recovery** (`bridge/nativeaot/`): Recovers type/method metadata and calling conventions for ahead-of-time compiled .NET binaries inside Ghidra — solves one of Decompilator's documented blind spots (ILSpy cannot decompile NativeAOT).
   - **Non-returning function repair** (`ReaGhidraNoReturnFix.java`): Fixes Ghidra misclassifying functions as noreturn, which otherwise truncates callers' decompiled C.
   - **Unified seed application** (`ReaGhidraApplySeeds.java`): One clean mechanism to feed external symbol/address tables (Go `pclntab`, IL2CPP `method-addresses.tsv`, unwind tables, Delphi maps) into Ghidra before exporting.
   - **Delphi string recovery** (`ReaGhidraDelphiStrings.java`): Improves output on Delphi Windows binaries.
   - **Cancellable read-ahead** (`abandon_decompile_read_ahead`): If background pre-decompilation is running after initial open, immediately yield when the user or agent requests a specific function.

---

### Priority 2: Make Decompilator's MCP Server "Agent-Budget Native"

Decompilator's MCP server (`src/mcp/server.ts`, `src/core/ai/tools.ts`) is already super clean and security-hardened (path allowlists, no network, `<untrusted-data-...>` wrapping). REA's MCP layer has four patterns that make AI agents noticeably smarter and less wasteful:

1. **Automatic Budget Summarization + Retained Views**
   - *REA idea:* Large results (function lists, JS module graphs, giant search outputs, dossiers) are saved under a content-addressed ID. When a tool output exceeds a configurable budget (default ~32 KiB), MCP returns a compact summary plus the exact follow-up arguments to page or filter the retained record without re-running the underlying tool.
   - *For Decompilator:* Decompilator already caches decompile results on disk by SHA-256! Adding an automatic summary fallback + `fields` / `filter` projection on large `identify`, `list_functions`, and `search` responses prevents context-window blowouts in Claude Code / Codex / Copilot.

2. **Structured Output (`structuredContent`) + Typed Recovery Errors**
   - *REA idea:* Every successful MCP call emits both human-readable text and `structuredContent` JSON; every error includes a machine-readable `code`, `retry_class`, and exact next-step arguments (e.g., when a tool is missing or a budget is exceeded).
   - *For Decompilator:* `src/core/ai/tools.ts` already computes a typed `data` object for every tool and passes it into `output(summary, parts, data)` — wiring `structuredContent` in `src/mcp/server.ts` is almost free!

3. **Built-in MCP Prompts (`prompts/list`, `prompts/get`)**
   - *REA idea:* Ships workflow prompts (`investigate_feature`, `compare_application_versions`, `audit_residual_unknowns`, `trace_crash`) that dynamically advertise only the routes whose backing tools are actually available.
   - *For Decompilator:* Register `prompts: {}` in `src/mcp/server.ts` with 3–4 focused prompts (e.g. `investigate_binary`, `trace_feature`, `audit_suspicious_file`, `explain_installer_layers`) that automatically omit Ghidra steps when Ghidra isn't installed.

4. **Explicit Coverage & Unknowns Reporting**
   - *REA idea:* Every result explicitly states `coverage` (`complete` / `partial` / `unknown` / `unavailable`) and `limitations[]` so an agent never mistakes a skipped file, truncated search, or unsupported protector for "nothing found."
   - *For Decompilator:* Standardize a compact `coverage` + `limitations` block across `identify`, `decompile`, `search`, and native tools (especially when `Decompile Deeply` hits depth/size/time limits or skips native/runtime libraries).

---

### Priority 3: Static JavaScript & Electron Application Graph + Modern JS Runtimes

Decompilator's JS pipeline (source maps + webcrack/QuickJS-WASM + esbuild/Metro splitters + ASAR) is already strong. REA adds two high-value layers on top of static JS without ever running the target:

1. **Modern Standalone JS Executables (Zero-Dependency Extractors)**
   - **Bun `--compile`** executables: parse the embedded Bun module graph and unpack stored JS/assets into Decompilator's layer pipeline.
   - **Deno `deno compile`** executables: extract the embedded virtual filesystem (`denort` trailer).
   - **Node.js SEA (Single Executable Applications)**: extract the embedded JS/blob resource.
   - **V8 Code Cache (`.jsc` / Bytenode)** header & string/constant inspection: explain and extract what's recoverable instead of showing binary noise.
   - **Electron Fuses static reader**: inspect Electron fuse bits (`RunAsNode`, `EnableCookieEncryption`, `OnlyLoadAppFromAsar`, `EnableNodeCliInspectArguments`, etc.) right inside `identify` and Electron reports.

2. **Electron / Web Semantic Architecture Map**
   - *REA idea:* Statically walk the AST of unpacked JS/Electron apps to build a cross-layer graph of: `BrowserWindow` creation → `preload` scripts → `contextBridge.exposeInMainWorld` APIs → `ipcMain.handle` / `ipcRenderer.invoke` channels → HTTP/WebSocket endpoints → `child_process` calls → native `.node` addon loads.
   - *For Decompilator:* Emit a readable `ARCHITECTURE.md` (and `architecture.json`) alongside unpacked Electron/JS bundles, and let MCP query it. When opening a 40 MB Electron app in VS Code, jumping straight to its IPC surface, preload bridge, and network endpoints is 10× more useful than staring at 300 unbundled webpack chunks.

---

### Priority 4: Static Cross-Version Binary & Function Diffing

- *REA idea:* `match_native_functions` + `compare_functions` pairs functions across two binaries *before* decompiling, using exact body hashes, symbol names, and optional CFG/call/string fingerprints. Ambiguous repeated candidates stay explicitly `unresolved` instead of producing false matches. Only the changed/interesting functions are then decompiled and compared.
- *For Decompilator:* Add a **Compare Two Files / Binaries** workflow (VS Code right-click on two selected files + MCP `diff_binaries` / `compare_functions`):
  - For archives/APKs/JARs/.NET/ASAR: content-hash tree diff, then decompile only changed classes/modules.
  - For native binaries: fast function-inventory & byte-hash matching first, then side-by-side Ghidra C diff for modified functions.

---

### Priority 5: High-ROI Zero-Dependency Static Format Parsers

Every one of these is pure TypeScript, strictly static, zero-install, and directly advances Decompilator's "open anything that doesn't open traditionally" mission:

| Format / Feature | Value for Decompilator | Effort |
| --- | --- | --- |
| **AI Model Files** (GGUF, safetensors, PyTorch `.pt`/`.pth` static pickle walker) | Huge developer demand; safe static pickle opcode walk detects embedded code execution (`os.system`, `subprocess`, `eval`) without ever unpickling | Low–Medium |
| **Instant Binary Hardening & Metadata** (PE Authenticode certs, ASLR/DEP/CFG/PIE/RELRO/canaries, Go `BuildInfo` modules/flags, ELF/PE unwind function counts, Mach-O `LC_FUNCTION_STARTS` & entitlements/privacy manifests, APK v1–v4 signatures) | Enriches `Identify File Format` and gives instant triage in milliseconds before Ghidra even starts | Low–Medium |
| **Qt Resources (`.rcc` & embedded in PE/ELF)** | Unlocks QML source, UI layouts, and embedded assets inside countless desktop apps | Low |
| **Godot `.pck` (formats 1–4)** | Natural sibling to Decompilator's existing Unity support | Low |
| **`.NET` BAML (WPF XAML), `.resources`, & Protobuf `FileDescriptorProto` recovery** | Recovers WPF UI definitions, embedded resources, and `.proto` schemas statically | Medium |
| **SQLite database inspector** | Already listed under Decompilator's "Known, but not opened yet" in `docs/FORMATS.md`! Node 22.5+/24+ even has built-in `node:sqlite` or a pure-TS page/schema reader | Low |
| **Java `jimage` (`lib/modules`)** | Opens modern jlink-packaged Java desktop apps | Low |
| **Firmware & Embedded Containers** (ESP32 flash/NVS, DeviceTree `.dtb`, Android `boot.img`/OTA/sparse/vbmeta, ext4/erofs/ubifs/iso9660) | Closes Phase 4 item 10 in `docs/REVIEW.md` without needing Linux-only `unblob` | Medium–High (incremental) |

---

### Priority 6: Multi-Provider Native Backends & Standalone CLI

1. **Optional Secondary Native Decompilers Behind `NativeProvider`**
   - Decompilator already separated `NativeProvider` / `NativeSession` in `src/core/ai/native.ts`.
   - Following REA's adapter pattern, optionally support user-installed **Binary Ninja** (live GUI or headless), **IDA Pro**, **Cutter/Rizin**, or **Kuna** (fast native decompiler on Linux/macOS/WSL2) for users who already own them — enabling **Decompile With…** and side-by-side second opinions without changing Decompilator's zero-setup Ghidra default.

2. **Thin CLI + `doctor` Mode on the Existing `dist/mcp.js` Bundle**
   - REA shares one engine across MCP and CLI (`rea identify`, `rea doctor --json`, `rea analyze-javascript-application`).
   - Adding subcommands (`identify`, `decompile`, `doctor --json`) to Decompilator's already-bundled Node entrypoint gives scriptable terminal access and one-command environment diagnostics for bug reports, with almost zero new code.

---

## 3. What NOT to Borrow from REA

Staying focused on Decompilator's strengths matters just as much as borrowing good ideas:

1. **Do NOT add live execution / runtime instrumentation to core Decompilator** (Frida, GDB/LLDB process attach, mitmproxy, CDP browser driving, ADB shell, RL replay environments).
   - Decompilator's #1 trust promise is **"the file you open is never run."** Adding dynamic execution shatters that simple security guarantee, complicates VS Code Workspace Trust, and explodes OS-specific maintenance (Windows ACLs, SIP on macOS, ptrace on Linux).
2. **Do NOT adopt REA's heavyweight evidence-commitment / obligation-ledger bureaucracy.**
   - REA maintains RFC-8785 canonical hash envelopes, formal reconstruction obligation ledgers, and ~100+ specialized MCP tools designed for autonomous clean-room proofs. For Decompilator, a lightweight `coverage` + `limitations` + cached-result paging model gives 90% of the benefit with 5% of the complexity.
3. **Do NOT drop Decompilator's auto-downloading toolchain UX.**
   - REA requires users to manually install and wire up engines. Decompilator's single-page SHA-256-pinned **Manage Tools** experience is a major competitive advantage — keep it front and center.

---

## 4. Suggested Implementation Sequence for Decompilator

If tackling these incrementally in order of user & agent impact:

1. **Wave 1 — Quick Wins (1–2 PRs each):**
   - Wire `structuredContent` + `coverage`/`limitations` + 3–4 dynamic MCP Prompts in `src/mcp/server.ts`.
   - Enrich `identify` with instant static metadata: Electron fuses, Go `BuildInfo`, binary hardening flags, PE Authenticode / APK signature summary, and AI model headers (GGUF/safetensors/safe pickle scan).
2. **Wave 2 — Ghidra Power-Up:**
   - Add `function_dossier` (composite view), `define_types` / `annotate_function` / `batch_rename`, `read_bytes` / `search_bytes`, and assembly output to `DecompilatorBridge.java` + `nativeTools.ts`.
   - Port/adapt NativeAOT metadata recovery and NoReturn fixes into Decompilator's Ghidra scripts.
3. **Wave 3 — Modern JS & High-Demand Formats:**
   - Add Bun `--compile`, Deno `deno compile`, and Node SEA extractors into the layer pipeline.
   - Add static Electron/JS IPC + endpoint + preload architecture summary (`ARCHITECTURE.md`).
   - Add pure-TS readers for SQLite, Qt `.rcc`, and Godot `.pck`.
4. **Wave 4 — Diffing & Multi-Provider:**
   - Static two-file / two-binary diff (`Compare with Decompilator` + MCP `compare_binaries` / `compare_functions`).
   - Optional user-installed IDA / Binary Ninja / Rizin adapters behind `NativeProvider`.
