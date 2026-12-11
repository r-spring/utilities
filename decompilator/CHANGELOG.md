# Changelog

## 0.2.0 (2026-12-11)

Make what exists really work. Fixes the bugs in [docs/REVIEW.md](docs/REVIEW.md).

- **Core split from VS Code.** Detection, handlers, dispatcher, process runner,
  archive readers and the result cache live in `src/core` with no VS Code
  imports; `src/vscode` is a thin adapter.
- **Format detection rewritten** with real header parsing: Java class versus
  Mach-O universal binary, PE details and .NET (ranked above plain PE), UPX and
  other packers, installers and self-extractors in the overlay (NSIS, Inno
  Setup, PyInstaller, 7z, RAR, ZIP) without needing `.exe`, the ZIP family by
  content (APK, AAB, JAR, WAR, VSIX, XPI, WebExtension, MSIX, IPA, NuGet, Office,
  wheel), MSI only from its CLSID or table streams, a magic table for archives,
  bytecode and images, and JavaScript as plain, minified, bundle or obfuscated.
  Every match has a label and details.
- **Fallback between handlers.** Handlers report honestly whether they can run
  (Java decompilers check for Java and their JAR); Decompile tries the next one
  and says why each was skipped. A handler chosen in Decompile With… runs even
  when detection did not pick it. Folders are refused with a message.
- **Process runner:** spawn errors are reported, cancel and timeout kill the
  whole process tree, every run has a time limit, output is capped. Ghidra's
  `analyzeHeadless.bat` runs through cmd.exe with strict quoting; the input is
  staged under a safe ASCII name.
- **Safe unpacking:** ZIP and CRX are streamed to disk with limits on total
  size, file count, file size and compression ratio; entry names with `..`,
  absolute paths, drive letters or Windows device names never escape the output
  folder. Differential CRX updates get a clear message. The binary
  `AndroidManifest.xml` of an APK is decoded to `AndroidManifest.decoded.xml`.
- **Electron `.asar`** and **JavaScript** are now detected, so their handlers
  run (webcrack only from a source checkout).
- **Ghidra script:** 60 s per function, UTF-8 output, failed and timed-out
  functions listed at the end, Jython and PyGhidra.
- **Results are cached on disk** by SHA-256 and handler (`result.json` plus the
  output), reused instantly, shown read-only under `decompilator:/` and in a new
  **Decompilator** view in the Explorer. The workspace folders are no longer
  changed while decompiling; **Add to Workspace (for Search)** does it on
  request. New commands: **Decompile Again (Ignore Saved Result)**, **Clear
  Cache**, **Forget Always-Allowed Tools**. The cache has a size limit
  (`decompilator.cache.maxSizeMB`) and drops the least recently used results.
- **Identify File Format** opens a full report with details and the handlers
  that would run, and why each one is or is not available.
- **`decompilator.security.confirmExternalProcess`** now works: a prompt names
  the tool and the file, with "Always Allow" per tool. New
  `decompilator.processTimeoutMinutes`.
- **`package.json` tells the truth:** settings, commands, keywords and AI tools
  without code are removed (toolchain download and checksum switches, IDA,
  Binary Ninja and Python paths, preferred handlers, AI and logging settings,
  the language model tools, Install/Update Toolchain), as are the missing icon
  and `engines.node`. The Java and Ghidra path settings are machine-scoped.
- **Dependencies:** `fflate` and `@electron/asar` replaced by the extension's
  own readers; the lockfile is back in sync.
- **Tests and CI:** Vitest unit tests for the core; GitHub Actions runs
  typecheck, lint, tests, build and packaging on Windows, macOS and Linux.

## 0.1.0 (2026-12-10)

Renamed from "Decompiler Pro" to **Decompilator**.

- Extension name `decompilator`, display name "Decompilator", publisher
  `r-spring`; extension id is now `r-spring.decompilator`.
- Command ids `decompiler-pro.*` are now `decompilator.*`; the command
  category is "Decompilator".
- Settings `decompilerPro.*` are now `decompilator.*`. The extension was never
  published, so nothing is migrated.
- Virtual filesystem scheme `decompiler-pro:` is now `decompilator:`; the
  workspace folder and output channel are named "Decompilator".
- AI tool names are now `decompilator_decompile` and
  `decompilator_detectFormat`.
- Repository moved to https://github.com/r-spring/decompilator; `repository`,
  `bugs` and `homepage` in `package.json` point there.
- README rewritten to match the code: what works today, what needs an
  external tool, what is not reachable or not built yet, and how to install
  from source.
- Docs and plans use the new name.

## 0.0.1 (2026-05-17)

- First scaffold: dispatcher, format detection, in-memory output filesystem,
  CRX / ZIP / Electron `.asar` / webcrack handlers, and Java (JADX, Vineflower,
  CFR) and Ghidra handlers that use tools you install yourself.
- Implementation plan for all four format tiers in `docs/`.
