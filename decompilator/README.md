# Decompilator

> Open the unopenable. Right-click a file in VS Code to find out what it is,
> then decompile or unpack it.

Decompilator is a TypeScript rewrite of [tintinweb/vscode-decompiler] with a
much wider format scope. It was called "Decompiler Pro" until version 0.1.0.

**Status:** early, in development. Not on the VS Code Marketplace or Open VSX;
install it from source (below). The code review that drove version 0.2.0, with
the status of each bug, is in [docs/REVIEW.md](docs/REVIEW.md). The
tool-by-tool plan is in [docs/IMPLEMENTATION_PLAN.md].

## How it works

Right-click a file in the Explorer (or run the command from the Command
Palette and pick a file):

- **Decompile** runs the best handler for the detected format. If that handler
  is not set up or fails, the next one is tried, and you are told why each one
  was skipped.
- **Decompile With…** lets you choose the handler, including ones that do not
  match the detected format.
- **Decompile Again (Ignore Saved Result)** runs again instead of opening the
  saved result.
- **Identify File Format** opens a report: what the file is (with details such
  as architecture, .NET runtime, packer, Python or Java version), and which
  handlers would run and whether each one is ready.

Results are saved on disk, keyed by the file's SHA-256 and the handler, so the
same file opens instantly the next time, even from another folder. They are
listed in the **Decompilator** view in the Explorer, served read-only under
`decompilator:/`, and the main file (a decoded `AndroidManifest.xml`, the
extension's `manifest.json`, the Ghidra C file…) opens by itself. To search a
result with VS Code's search, use **Add to Workspace (for Search)** on it.

Detection reads the file's headers, not its name. The extension only breaks
ties, for example between two ZIP-based formats with equally strong evidence.

## What works today

Built in, no other tools needed:

| Format | What you get |
|---|---|
| Chrome / Edge extensions: `.crx` (CRX2 and CRX3) | The extension unpacked, `manifest.json` opened. A differential update (`CrOD`) gets a clear message. |
| ZIP-based formats: `.apk`, `.aab`, `.jar`, `.war`, `.vsix`, `.xpi`, zipped WebExtensions, `.msix` / `.appx`, `.ipa`, `.nupkg`, `.whl`, Office files, `.zip` | The archive unpacked. For an APK the binary `AndroidManifest.xml` is decoded to `AndroidManifest.decoded.xml`. |
| Electron `.asar` | The app unpacked, its main script opened. Files kept in `app.asar.unpacked` next to it are included. |

Unpacking is streamed to disk with limits on total size, number of files,
size of one file and compression ratio (zip bombs stop early), and entry names
that would point outside the output folder are skipped.

Needs a tool you install yourself:

| Format | Handler | What you need |
|---|---|---|
| `.apk`, `.aab`, `.dex`, `.jar`, `.class` | JADX | Java 17+ and the JADX release unzipped into `<global storage>/toolchain/jadx/` |
| `.jar`, `.war`, `.class` | Vineflower, CFR | Java 17+ and `vineflower-<version>.jar` or `cfr-<version>.jar` in `<global storage>/toolchain/vineflower/` or `.../cfr/` |
| PE (EXE, DLL), ELF, Mach-O | Ghidra (headless) | Ghidra installed; `decompilator.ghidra.path` set to its folder, or `GHIDRA_INSTALL_DIR`, or `analyzeHeadless` / `ghidraRun` on `PATH` |

Java is found through `decompilator.java.path`, then `JAVA_HOME`, then `PATH`.
`<global storage>` is the extension's folder in VS Code's global storage (on
Windows `%APPDATA%\Code\User\globalStorage\r-spring.decompilator`). When a tool
is missing, **Identify File Format** and the error message say exactly what to
put where. Automatic download of the JARs is planned.

Ghidra gives each function up to 60 seconds and lists the functions that
failed or timed out at the end of the C file. Every external program runs with
a time limit (`decompilator.processTimeoutMinutes`), and cancelling stops it
and everything it started.

Only when running from a source checkout: **JavaScript deobfuscation and
unbundling** with webcrack (an optional dependency with a native module, not
included in a packaged extension).

Detected, but no handler yet: .NET assemblies, NSIS / Inno Setup / WiX
installers, MSI, PyInstaller bundles, Python and Lua bytecode, WebAssembly,
compressed files and other archives (gzip, xz, 7z, RAR, CAB, tar, deb, rpm…),
disc and filesystem images, SQLite and more.
**Identify File Format** shows them with their details; **Decompile** says no
handler takes them yet.

## Commands and settings

| Command | Does |
|---|---|
| Decompilator: Decompile | Decompile the selected file(s) |
| Decompilator: Decompile With… | Pick a handler, then decompile |
| Decompilator: Decompile Again (Ignore Saved Result) | Run again, replacing the saved result |
| Decompilator: Identify File Format | Show the format report |
| Decompilator: Clear Cache (Delete All Saved Results) | Delete every saved result |
| Decompilator: Forget Always-Allowed Tools | Ask again before running external tools |
| Decompilator: Show Log | Open the "Decompilator" log |

In the Decompilator view, each result also has Open Main File, Show Run
Details, Add to Workspace (for Search), Decompile Again and Delete Result.

| Setting | Default | Does |
|---|---|---|
| `decompilator.java.path` | empty | Java program or JDK/JRE folder |
| `decompilator.ghidra.path` | empty | Ghidra folder or its `analyzeHeadless` script |
| `decompilator.security.confirmExternalProcess` | `true` | Ask before an external program runs, naming the tool and the file |
| `decompilator.cache.maxSizeMB` | `2048` | Size limit for saved results; the least recently used go first |
| `decompilator.processTimeoutMinutes` | `30` | Time limit for one external program |

The two path settings can only be set in user (machine) settings, not by a
workspace. Decompiling is turned off in Restricted Mode, because it runs
external programs; identifying formats and viewing saved results still work.

## Install from source

```powershell
git clone https://github.com/r-spring/decompilator.git
cd decompilator
npm install
npm run build
code .                   # then press F5 ("Run Extension") to open a test window
```

`npm install` tries to build webcrack's `isolated-vm` dependency, which needs a
C++ toolchain; if that fails, npm skips webcrack and everything else works.

Checks: `npm run typecheck`, `npm run lint`, `npm test`. A `.vsix` is built
with `npm run package`. CI runs all of these on Windows, macOS and Linux.

## Architecture in 30 seconds

```
src/core     no VS Code imports; also usable from tests or a CLI
  detect/      headers -> ranked FormatMatch[] with label and details
  dispatcher   candidates by format and priority; available()? confirm? run;
               fall back to the next handler; record every attempt
  handlers/    each writes into a real output folder
  archive/     streaming ZIP / asar / CRX readers with limits, AXML decoder
  process/     runner with time limit, cancel, tree kill, safe .bat quoting
  cache        <global storage>/cache/<sha256>/<handler>/result.json + output/
src/vscode   commands, the results view, the read-only decompilator: file system
```

The Handler interface is in [src/core/types.ts](src/core/types.ts). Adding a
tool is one handler file plus one line in
[src/core/handlers/index.ts](src/core/handlers/index.ts).

## License and credit

MIT. Built on the ideas of [tintinweb/vscode-decompiler] by tintinweb. It runs
third-party tools, each under its own license; see
[docs/THIRD_PARTY_LICENSES.md]. External tools run as separate processes; none
is linked into or shipped with this extension.

[tintinweb/vscode-decompiler]: https://github.com/tintinweb/vscode-decompiler
[docs/IMPLEMENTATION_PLAN.md]: docs/IMPLEMENTATION_PLAN.md
[docs/THIRD_PARTY_LICENSES.md]: docs/THIRD_PARTY_LICENSES.md
