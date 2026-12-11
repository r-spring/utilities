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

Every row below is checked in CI on real files (see "Tests" at the end), except
what the "Not tested" line names.

Built in, no other tools needed:

| Format | What you get |
|---|---|
| Chrome / Edge extensions: `.crx` (CRX2 and CRX3) | The extension unpacked, `manifest.json` opened. A differential update (`CrOD`) gets a clear message. |
| ZIP-based formats: `.apk`, `.aab`, `.jar`, `.war`, `.vsix`, `.xpi`, zipped WebExtensions, `.msix` / `.appx`, `.ipa`, `.nupkg`, `.whl`, Office files, `.zip` | The archive unpacked. For an APK the binary `AndroidManifest.xml` is decoded to `AndroidManifest.decoded.xml`. |
| Electron `.asar` | The app unpacked, its main script opened. Files kept in `app.asar.unpacked` next to it are included. |
| JavaScript with a source map: inline, the map the file names, `<file>.map` next to it, or maps inside webpack's `eval` modules; also a `.map` file on its own | The original files (TypeScript, JSX, CSS…) rebuilt under their original names in `sources/`, the app's entry opened. Names that would point outside the output folder are made safe. Files the map lists without their content are named in `sources-missing.txt`. A map on a web server is not downloaded; the result says where to save it. |
| JavaScript bundles: webpack 5 and 4 (main files and chunks), Browserify, esbuild, Metro (React Native, plain JavaScript: `.bundle`, `.jsbundle`) | One file per module in `modules/`, named by path when the bundle records it (webpack development builds, esbuild's comments, Metro development builds), by module id otherwise; `deobfuscated.js` is the whole file, unminified. Rollup, Vite and minified esbuild merge all modules into one scope, so their boundaries are gone: the file stays whole and readable, and the result says why. |
| Obfuscated and minified JavaScript (obfuscator.io / javascript-obfuscator style) | Strings decoded, obfuscator names like `_0x1a2b` renamed to short ones that say what they are (`p1` for a parameter, `f1` for a function), code unminified (webcrack 2.16.0). Files over 20 MB, or when that fails, are formatted with js-beautify instead. **Decompile With… > Pretty-print JavaScript** only formats. |

Unpacking is streamed to disk with limits on total size, number of files,
size of one file and compression ratio (zip bombs stop early), and entry names
that would point outside the output folder are skipped.

**JavaScript: what runs where.** The file's own code is never run. Source maps
are read as data; webcrack (bundled) and Decompilator's Metro and esbuild
splitters work on the syntax tree. The one exception is an obfuscator's string
decoder, which webcrack has to call to get the strings back: it runs in QuickJS
compiled to WebAssembly, with no file system, network, Node.js or VS Code access,
a 256 MB memory limit and 10 seconds per call, inside a separate process on VS
Code's own runtime that is stopped at the time limit or on Cancel. Each result
has a `RECOVERY.md` saying what came back, what did not, and why. Not tested on
the output of the real tools: Browserify and webpack 4 bundles and Metro bundles
(tested on hand-written files in the shape those tools write).

Downloaded on first use, nothing to set up (Windows x64, macOS, Linux):

| Format | Tool | What you get |
|---|---|---|
| `.jar`, `.war`, `.class` | Vineflower; CFR as the fallback; JADX on request | Java sources, opened at the JAR's `Main-Class`. A `.class` file inside its package folders is decompiled with its nested classes. |
| `.apk`, `.dex`, `.aab` | JADX | Java sources, resources and the decoded `AndroidManifest.xml`, which opens first. |
| .NET `.dll` / `.exe` | ILSpy (`ilspycmd`) | A C# project, one file per type, opened at `Main`. ReadyToRun images give full C# from their IL; mixed-mode assemblies say that the native part needs Ghidra. |
| .NET single-file apps (`PublishSingleFile`) | ILSpy | The bundle unpacked into `files/`, the app's own assemblies decompiled. In a self-contained bundle the framework assemblies are unpacked but not decompiled. |
| `.wasm` | WABT | `wasm-decompile` pseudo-code, with the exact `wasm2wat` text beside it. Not on Intel Macs: WABT publishes no build for them. |

Not tested in CI: `.war` and `.aab` files; ReadyToRun images, self-contained
and compressed single-file apps (their detection is unit-tested); mixed-mode
assemblies; Intel Macs and Linux on ARM.

The first time a tool is needed, Decompilator asks once: "Download JADX 1.5.7
(71 MB) from github.com?", naming the licence and the URL. Each download is
pinned by URL, size and SHA-256 and checked while it streams; a file that does
not match is deleted and never run, and there is no switch to turn that off.
Java (Temurin JRE 21) is downloaded only when no Java 17 or newer is found, and
the .NET runtime (10.0.16) only on macOS and Linux ARM64, where ilspycmd needs
it, when no .NET 10 or newer is found. `decompilator.toolchain.autoDownload`
skips the question (never the check).

Before downloading, each tool is looked for in order: its setting
(`decompilator.java.path`, `jadx.path`, `vineflower.path`, `cfr.path`,
`ilspycmd.path`, `dotnet.path`, `wabt.path`), the usual environment variable
(`JAVA_HOME`, `DOTNET_ROOT`), `PATH`, and a copy downloaded earlier. Versions
are checked: a Java 11 on `PATH` is skipped, and a setting that points at one
gets a message saying so. **Decompilator: Manage Tools** shows where each tool
was found, its version or what would be downloaded, and installs, updates or
removes downloads; **Clear Downloaded Tools** deletes them all.

You install Ghidra yourself (it is about 570 MB):

| Format | Tool | What you get |
|---|---|---|
| PE (EXE, DLL), ELF, Mach-O | Ghidra 11.x or 12.x, headless | One C file per function under `functions/`, `index.md` and `functions.tsv` (name, address, size, decompile status), `strings.txt`, `imports.txt`, `exports.txt`. `main` (or `WinMain`, `DllMain`, else an entry point) opens first. |

Point `decompilator.ghidra.path` at the Ghidra folder, or set
`GHIDRA_INSTALL_DIR`, or put `ghidraRun` on `PATH`. Ghidra needs a JDK (Ghidra
12.2 needs JDK 25); when none is found, Decompilator downloads Temurin JDK 25
the same way as the other tools. Each function gets up to 60 seconds; the ones
that fail or time out are marked in the index. CI runs Ghidra 12.2 on Linux;
Ghidra 11.x and other operating systems are not tested.

Every external program runs with a time limit
(`decompilator.processTimeoutMinutes`), and cancelling stops it and everything
it started. A tool that exits with an error after writing output gives a
partial result with a warning.

Detected, but no handler yet: NSIS / Inno Setup / WiX installers, MSI,
PyInstaller bundles, Python and Lua bytecode, compressed files and other
archives (gzip, xz, 7z, RAR, CAB, tar, deb, rpm…), disc and filesystem images,
SQLite and more. **Identify File Format** shows them with their details;
**Decompile** says no handler takes them yet.
## Commands and settings

| Command | Does |
|---|---|
| Decompilator: Decompile | Decompile the selected file(s) |
| Decompilator: Decompile With… | Pick a handler, then decompile |
| Decompilator: Decompile Again (Ignore Saved Result) | Run again, replacing the saved result |
| Decompilator: Identify File Format | Show the format report |
| Decompilator: Clear Cache (Delete All Saved Results) | Delete every saved result |
| Decompilator: Forget Always-Allowed Tools | Ask again before running external tools |
| Decompilator: Manage Tools | See every tool and where it was found; install, update or remove downloads |
| Decompilator: Clear Downloaded Tools | Delete every downloaded tool |
| Decompilator: Show Log | Open the "Decompilator" log |

In the Decompilator view, each result also has Open Main File, Show Run
Details, Add to Workspace (for Search), Decompile Again and Delete Result.

| Setting | Default | Does |
|---|---|---|
| `decompilator.toolchain.autoDownload` | `false` | Download a missing tool without asking (the SHA-256 check always runs) |
| `decompilator.java.path` | empty | Java program or JDK/JRE folder |
| `decompilator.jadx.path`, `.vineflower.path`, `.cfr.path` | empty | A JAR (or JADX folder) to use instead of the download |
| `decompilator.ilspycmd.path`, `.dotnet.path`, `.wabt.path` | empty | ilspycmd, the `dotnet` program, or WABT's folder to use instead of the download |
| `decompilator.ghidra.path` | empty | Ghidra folder |
| `decompilator.security.confirmExternalProcess` | `true` | Ask before an external program runs, naming the tool and the file |
| `decompilator.cache.maxSizeMB` | `2048` | Size limit for saved results; the least recently used go first |
| `decompilator.processTimeoutMinutes` | `30` | Time limit for one external program |

The path settings, `autoDownload` and `confirmExternalProcess` can only be set
in user (machine) settings, never by a workspace. Decompiling is turned off in Restricted Mode, because it runs
external programs; identifying formats and viewing saved results still work.

## Install from source

```powershell
git clone https://github.com/r-spring/decompilator.git
cd decompilator
npm install
npm run build
code .                   # then press F5 ("Run Extension") to open a test window
```

`npm install` also fetches `isolated-vm`, a native module webcrack lists as a
dependency. Decompilator never loads it (its sandbox is QuickJS), and the build
leaves it out. If it fails to install (no prebuilt binary for your Node.js and
no C++ compiler), run `npm install --ignore-scripts` instead.

## Tests

- Unit tests (`npm test`): detection, archives, the downloader against a local
  HTTP server, locks, the toolbox, handlers with fake tools.
- Integration tests (`npm run test:integration`): the core pipeline with the
  real, downloaded tools on fixtures built by `test/fixtures/build.sh` (a JAR
  with a lambda, an inner and a generic class; DEX and APK from it; a .NET
  assembly and single-file app with records, async and LINQ; a WebAssembly
  module), checking class and method names and the absence of decompiler error
  markers. CI runs them on Windows, macOS and Linux, and Ghidra 12.2 on a C
  program on Linux.
- Extension-host test (`npm run test:exthost`): a real VS Code runs Decompile on
  a CRX and a JAR and reads the result back from `decompilator:/` (Linux in CI).
- JavaScript (`.github/workflows/js.yml`): webpack 5, esbuild, Rollup and
  javascript-obfuscator build fixtures from `test/fixtures/js/src` in CI. With the
  worker taken from the packaged `.vsix`, unpacked outside the repository, each
  kind of source map must give back the original files byte for byte, the bundles
  must split into modules, and the obfuscated strings must come back; on Windows,
  macOS and Linux, and in a real VS Code running the `.vsix` on Linux.

CI also runs `npm run typecheck`, `npm run lint`, the build and `vsce package`
on Windows, macOS and Linux.

## Architecture in 30 seconds

```
src/core     no VS Code imports; also usable from tests or a CLI
  detect/      headers -> ranked FormatMatch[] with label and details
  dispatcher   candidates by format and priority; available()? confirm? run;
               fall back to the next handler; record every attempt
  handlers/    each writes into a real output folder
  archive/     streaming ZIP / tar.gz / asar / CRX readers with limits, AXML decoder
  js/          source maps: find, parse, rebuild the original files
  toolchain/   pinned downloads, verified installs, where each tool is found
  process/     runner with time limit, cancel, tree kill, safe .bat quoting
  cache        <global storage>/cache/<sha256>/<handler>/result.json + output/
src/vscode   commands, the results view, the read-only decompilator: file system
src/jsworker the JavaScript worker process (webcrack, QuickJS sandbox, splitters,
             js-beautify), bundled into dist/jsworker.js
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
