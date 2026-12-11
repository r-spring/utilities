# Decompilator: code review and roadmap (2026-12-11)

A review of version 0.1.0, followed by what to build so it gets better at decompiling everything.

How this was done: every file under `src/`, the Ghidra script, `package.json`, the build config and the
README were read line by line. **The extension was not built or run.** Findings marked *expected* follow
from documented behaviour of VS Code or Node and still need a run to confirm.

## Verdict

The design is sound and small: detect the format, look up handlers, run the first one that is
available, show the result. The code is strict, tidy TypeScript. The README is honest.

But it is mostly a plan. There are about 1,900 lines of source and about 6,000 lines of plan documents.
Two things can work end to end today: unpacking browser extensions (`.crx`) and unpacking ZIP-family
files. The Java path and the native path each have a bug that stops them. Everything else is declared
but not built.

So the first job is not more formats. It is making the four handlers that exist actually work, and
removing the promises the code does not keep.

## What is good

- **Clear architecture.** `detect.ts` returns ranked matches, `registry.ts` maps formats to handlers,
  `dispatcher.ts` runs one. Adding a tool really is one file and one line.
- **Safe process launching.** `util/process.ts` never uses a shell and always passes arguments as an
  array, so a file name cannot inject a command.
- **Workspace trust is respected.** Both decompile commands refuse to run in an untrusted workspace.
- **The CRX parser is correct** for CRX2 and CRX3 headers.
- **Pinned downloads.** The tool manifest carries a SHA-256 for 18 of its 21 downloads, and an empty
  hash is refused when checking is on.
- **Strict compiler settings** (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).

## Bugs, most serious first

### 1. Ghidra cannot start on Windows (*expected*)

`native-ghidra.ts:52` launches `analyzeHeadless.bat` through `spawn` with `shell: false`. Since the
2024 Node security fix for batch files, Node refuses to spawn a `.bat` or `.cmd` that way and raises
`EINVAL`. `process.ts:101` then swallows that error and reports exit code `null`, so the user sees
"Ghidra exited with code null" with no reason.

Fix: on Windows start Ghidra without the batch file (call `java` with Ghidra's launcher class, or use
PyGhidra), and make `run()` return the spawn error text.

**Status (0.2.0): fixed in aa5e79a**, differently from the suggestion: the batch file is started
through `cmd.exe /d /s /v:off /c` with every argument quoted, and an argument containing a character
cmd.exe would still expand (`"`, `%`, `!`, `^`, a line break) is refused with a message. The input is
staged under a safe ASCII name first. Spawn errors are returned and shown. Checked on Windows CI with
a real batch file; not run against a real Ghidra installation.

**Status (0.3.0):** the batch file is no longer used on any system. Decompilator runs `java` with
Ghidra's own launcher class and the VM options Ghidra's `LaunchSupport` reports, the way the scripts
do. Checked in CI with Ghidra 12.2 on Linux; Windows and macOS were not run against a real Ghidra.

### 2. Java `.class` files are never recognised

`detect.ts:79-84` marks every file that starts with `CAFEBABE` as a Mach-O universal binary. The Java
probe on line 87 then tries to tell the two apart, but its test (`detect.ts:159`) is true for every
normal class file: bytes 4 to 7 of a class are `00 00 00 34` for Java 8, which is exactly what the test
treats as Mach-O. Result: a `.class` file is sent to Ghidra, or gets "No available handler for
macho-universal".

Fix: read bytes 4 to 7 as one number. Below about 40 it is a Mach-O architecture count; 45 and above it
is a Java class version. Apply the same rule in both probes.

**Status (0.2.0): fixed in eb907c6.** One probe decides, never both; unit-tested with class files and
a universal binary.

### 3. With Java installed, `.jar` and `.apk` fail instead of falling back

`_java-tool-base.ts:44` says a Java handler is available as soon as `java` is found. Whether the
tool's JAR exists is only checked later, in `run()`. JADX has the highest priority, so it is picked,
it fails ("toolchain manifest has not been pinned yet"), and `dispatcher.ts:84` never tries the next
handler. A machine with Java cannot even browse a `.jar` unless the user picks "Decompile with…".

Fix: `available()` must also check for the JAR, and the dispatcher should try the next candidate when
a handler fails.

**Status (0.2.0): fixed in aa5e79a.** Java handlers check for Java and their JAR; the dispatcher tries
the next handler when one is unavailable, declined or fails, and lists why for each. Unit-tested,
including an APK falling back to the built-in unpacker.

### 4. The first decompile in a single-folder window is probably lost (*expected*)

`extension.ts:154` adds the virtual folder with `updateWorkspaceFolders`. VS Code documents that
going from an empty or single-folder window to a multi-folder one restarts all extensions. The
decompile that was just started dies with it, and the in-memory output is wiped. The second attempt
works because the folder is already there.

Fix: stop depending on a workspace folder for showing results (see "Output" below).

**Status (0.2.0): fixed in 97c75e4.** Nothing touches the workspace folders during a decompile.
Results show in the Decompilator view and open from the read-only `decompilator:` file system. "Add to
Workspace (for Search)" adds a result's folder only when asked, and warns first when that will restart
the extensions. Not run in a VS Code window.

### 5. All output lives in memory

`decompileFsProvider.ts` keeps every output file in the extension process, and `ingestDirectory`
reads a tool's whole output tree into it. A large APK through JADX is tens of thousands of files.
Ghidra output for a large binary is one very big `.c` file. Both can exhaust the extension host. A
window reload also loses everything, leaving an empty "Decompilator" folder behind.

**Status (0.2.0): fixed in aa5e79a and 97c75e4.** Handlers write into a folder on disk,
`<global storage>/cache/<sha256>/<handler>/output/`, with a `result.json` beside it; the
`decompilator:` file system reads from there. Results survive reloads, are reused for the same
content, and are evicted least recently used first above `decompilator.cache.maxSizeMB`.

### 6. Results that have a best file to open never open it

Handlers return `kind: 'tree'` together with a `primaryUri` (the manifest, `MainActivity.java`).
`extension.ts:166-172` only opens a file for `kind: 'single'`, so for trees it just shows the
Explorer. The user has to hunt for the output.

**Status (0.2.0): fixed in 97c75e4.** The result's main file always opens, and the result is
revealed in the Decompilator view. Not run in a VS Code window.

### 7. Cancel leaves the tool running on Windows; nothing ever times out

`process.ts:84` kills only the process it started. Ghidra's batch file and the JVM it starts keep
running. No handler passes `timeoutMs`, and `ghidra_decompile.py` gives each function unlimited time,
so one bad function can hang a run for good.

**Status (0.2.0): fixed in aa5e79a.** Cancel and timeout kill the whole process tree (`taskkill /T /F`
on Windows, the process group elsewhere); the time limit is required by the runner and set by
`decompilator.processTimeoutMinutes`; the Ghidra script gives each function 60 s and lists the ones
that failed. Tree killing is checked on all three operating systems in CI with real child and
grandchild processes; the Ghidra script was not run.

### 8. Smaller defects

| Where | Problem |
|---|---|
| `package.json` menus | "Decompile" is offered on folders; `detect()` then throws an unhandled error |
| `dispatcher.ts:41-44` | A forced handler still needs some format to be detected first, and is handed the top match, not the format it was picked for |
| `detect.ts:113` | Every OLE file (old Word, Excel, Outlook files) is called an MSI |
| `detect.ts:117-122` | NSIS and Inno Setup are looked for only in the first 64 KB, and only when the file ends in `.exe`. Their markers can sit later in the file |
| `detect.ts:100` | Python bytecode is detected by extension only |
| `detect.ts` | No rule for `.asar` or JavaScript, so those two handlers can never be chosen. No .NET check, so .NET programs go to Ghidra, which gives poor results for them |
| `zip-based.ts:37,51` | The whole archive is read and unpacked in one blocking call with no size limit (a zip bomb freezes or kills the extension host). Entry names containing `..` are not cleaned |
| `zip-based.ts:81` | `AndroidManifest.xml` inside an APK is binary, but it is opened as XML text |
| `_java-tool-base.ts:84` | Any non-zero exit throws away the whole output. Decompilers often exit non-zero after a partial success. *Verify with JADX* |
| `_java-tool-base.ts:127` | Expects `jadx.jar`; JADX ships as a zip with a launcher and a `lib` folder. *Verify* |
| `js-webcrack.ts:93` | *Expected:* webcrack needs the native `isolated-vm` module, which a single bundled file cannot carry, and the packaged extension excludes `node_modules`. It is unlikely to work from an installed `.vsix` |
| `ghidra_decompile.py:58` | Writes function names as plain `str`; a non-ASCII symbol name can abort the run |
| `package.json:8` | `media/icon.png` does not exist, so packaging fails |

**Status (0.2.0), row by row:**

- Folders: fixed in 66eea28 (menus offer the commands on files only) and 97c75e4 (a folder from
  anywhere else gets a message, not an error).
- Forced handler: fixed in aa5e79a. It runs without any detection and gets the detected format it
  takes, or its own first format.
- OLE: fixed in eb907c6. MSI only from the root CLSID or MSI table streams; other files are reported as
  OLE documents (Word, Excel, Outlook…).
- NSIS and Inno Setup: fixed in eb907c6. Found in the PE overlay or resources, whatever the extension.
- Python bytecode: fixed in eb907c6, by its magic number with the Python version.
- asar, JavaScript, .NET: detection fixed in eb907c6, so the asar and webcrack handlers are now chosen.
  .NET is detected and ranked above plain PE, but there is no .NET decompiler yet, so Decompile still
  falls back to Ghidra and says the file is a .NET assembly it cannot open yet.
  **0.3.0:** .NET assemblies and single-file apps are decompiled to C# by ilspycmd 11.2.0.10050,
  checked in CI on Windows, macOS and Linux.
- ZIP: fixed in eb907c6. Streamed to disk with limits on total size, file count, file size and ratio;
  `..`, absolute paths, drive letters and device names never leave the output folder.
- Binary `AndroidManifest.xml`: fixed in eb907c6 and aa5e79a; decoded to `AndroidManifest.decoded.xml`
  and opened.
- Non-zero exit: fixed in aa5e79a. Output is kept with a warning when the tool wrote files. Not checked
  against a real JADX run. **0.3.0:** tested with fake tools; none of the CI fixtures makes a real
  tool exit non-zero, so that path is still not seen with a real one.
- JADX layout: fixed in aa5e79a. Any `jadx-*.jar` in `toolchain/jadx/` or its `lib/` is used with
  `jadx.cli.JadxCLI`. Not checked against a real JADX release. **0.3.0:** checked: the pinned JADX
  1.5.7 release zip (`lib/jadx-1.5.7-all.jar`) decompiles a JAR, a DEX and an APK in CI on three
  systems.
- webcrack: not fixed, by design for now. It stays an optional dependency, is never bundled, and the
  handler says honestly that it is unavailable in a packaged extension. Running it in its own Node
  process is the roadmap item (Phase 4, item 3). **Unreleased: fixed.** webcrack is bundled into its
  own worker, `dist/jsworker.js`, run in a separate process on VS Code's runtime, with a QuickJS
  (WebAssembly) sandbox in place of `isolated-vm`. CI runs it from the packaged `.vsix`, unpacked
  outside the repository, on three systems and in a real VS Code (`.github/workflows/js.yml`).
- Ghidra script names: fixed in aa5e79a; all text is written as UTF-8 and progress names are ASCII-safe.
- Icon: fixed in 66eea28 by removing the reference; CI now builds the `.vsix`.

## Promises the code does not keep

These matter more than they look, because a user reads a setting as a fact.

| Declared | Reality |
|---|---|
| `security.confirmExternalProcess` (default on): "Show a confirmation prompt before spawning any external tool" | Never read. No prompt exists |
| Two AI tools in `languageModelTools` | Never registered. *Expected:* they show up for Copilot and Claude and fail when called |
| "Install/Update Toolchain" command | Shows a message saying downloads are wired up. They are not: `ToolchainManager` is never created |
| `toolchain.*`, `handlers.*.preferred`, `idaPro.path`, `binaryNinja.path`, `python.path`, `ai.*`, `logging.level` | Never read |
| Description and keywords list .NET, Python, Lua, WASM, firmware, installers, IDA, Binary Ninja | No handler for any of them |

Until they are built, remove them from `package.json`. Add each back with the code that makes it true.

**Status (0.2.0):** the confirm prompt is built (97c75e4); everything else in this table was removed
from `package.json` and the description and keywords were rewritten (66eea28).

**Status (0.3.0):** the toolchain command is back as **Manage Tools** and **Clear Downloaded Tools**,
with a working `ToolchainManager` behind them; `toolchain.autoDownload` came back with the code that
reads it; .NET and WebAssembly came back to the description and keywords with their handlers.

## Security

Good: no shell, argument arrays, the trust gate, checksum pins.

To fix:

- **Tool paths can be set by a workspace.** `java.path` and `ghidra.path` have the default scope, so a
  repository's `.vscode/settings.json` can point them at any program, which then runs on "Decompile".
  Only the trust gate stands in the way. Give every path setting `"scope": "machine"`.
- **The confirm prompt does not exist** (above). Build it or delete it.
- **No limits on unpacking**: total size, file count, compression ratio, nesting depth.
- **`toolchain.verifyChecksums` can be switched off**, after which a downloaded program would run
  unchecked. Remove the switch.
- **When the AI tools are built**, make each call ask the user first. An agent reading a hostile file
  could otherwise be talked into decompiling paths it should not touch.
- **There are no tests and no CI.** The class-file bug above would have been caught by one test with a
  40-byte fixture.

**Status (0.2.0):** path settings are machine-scoped and the checksum switch is gone (66eea28; the
downloader always verifies, aa5e79a); the confirm prompt exists (97c75e4); unpacking has size, count
and ratio limits (eb907c6; nesting depth comes with nested unpacking); the AI tools were removed;
unit tests and CI on three operating systems were added (99eb9a7).

**Status (0.3.0):** every download is checked against its pinned size and SHA-256 while it streams,
also when `toolchain.autoDownload` skips the question, and nothing is run before that. Every tool path
setting, `toolchain.autoDownload` and `security.confirmExternalProcess` are machine-scoped. A unit
test keeps every pinned URL on github.com, api.nuget.org or builds.dotnet.microsoft.com. Tool archives
are unpacked by the built-in streaming readers, with their size limits and name checks, and links
in them become copies.

**Status (unreleased):** nesting depth is limited now that unpacking is nested
(`decompilator.deep.maxDepth`), with limits on files, total size and time across all layers. External
unpackers are watched while they write and stopped past the size limit; links they leave behind are
removed, and no child is taken from outside its parent's output folder. Encrypted archives are
reported, never prompted for.

---

# Roadmap: better at decompiling everything

The existing plan documents (`docs/plans/`) are a good catalogue of tools, versions and checksums.
What they do not cover is the order below, and three ideas that matter more than any single tool:
knowing exactly what a file is, unpacking in layers, and keeping the native decompiler running.

## Phase 1. Make what exists work

1. Fix bugs 1 to 7 above.
2. **Wire the tool downloader.** `ToolchainManager` and the manifest are written; they need archive
   extraction and one call from each handler. After this, right-click on a `.jar` works with nothing
   to set up. Download a Java runtime the same way, so Java is not a prerequisite either.
   **Status (0.3.0): done.** Each handler asks the toolbox, which downloads, verifies and installs on
   first use; Temurin JRE 21 comes down only when no Java 17 or newer is found.
3. **Output on disk, not in memory.** Write results to a cache folder keyed by the file's SHA-256.
   Serve them through a read-only provider, shown in the extension's own tree view. Opening the same
   file again is then instant, reloads lose nothing, and no workspace folder is needed. Offer "Add to
   workspace" for people who want search across the output.
4. **Try the next handler on failure**, and say which ones were tried and why each failed.
5. **Tests and CI.** One tiny fixture per format for detection. A GitHub Actions build that packages
   the `.vsix` on Windows, macOS and Linux.
6. Delete every declared setting, command and tool that has no code behind it.

## Phase 2. Know what the file is

Everything downstream depends on this, and today it is mostly the file extension.

- **Parse, do not sniff.** Read the PE headers properly: a CLR header means .NET; section names and
  the overlay tell you UPX, NSIS, Inno Setup, PyInstaller, Nuitka, AutoIt, a .NET single-file bundle,
  a Go or Rust build. Read the end of the file as well as the start: ZIP, PyInstaller and most
  installers keep their marker there.
- **Look inside ZIPs.** Decide by content, not extension: `classes.dex` is an APK,
  `META-INF/MANIFEST.MF` a JAR, `Payload/*.app` an iOS app, `[Content_Types].xml` an Office file or a
  NuGet package, and so on.
- **Add Detect It Easy (`diec`, MIT) as an optional second opinion.** It already identifies the
  compiler, packer, protector and installer of nearly everything. One download makes routing far
  better and lets the extension say "packed with X" instead of failing.
- **More magic numbers**: Python bytecode by version table, tar, gzip, xz, zstd, 7z, rar, `.deb`,
  `.rpm`, asar, LuaJIT, Hermes bytecode, Flash, Unity bundles, LLVM bitcode.
- **Show the user what was found** before doing anything slow: format, architecture, compiler, packer,
  and what each available handler will do.

## Phase 3. Unpack in layers

Real files are nested. An installer holds an Electron app, which holds an `.asar`, which holds a
bundled JavaScript file. An APK holds Java code, native libraries, and maybe a React Native or Unity
payload. Today one handler runs once and stops.

Build a pipeline: a handler may return children, each child is detected and handled in turn, with a
depth limit and a size limit. Show the result as one tree. Add a command "Decompile deeply". This
single change does more for "everything" than any ten new tools.

Useful chains:

| Starts as | Layers |
|---|---|
| Windows installer | NSIS / Inno / MSI / WiX → program files → each one detected again |
| Electron app | `.exe` → `app.asar` → bundled JS → unbundle and clean up, or rebuild from source maps |
| APK | DEX → Java; `lib/*.so` → native; `assets` → Hermes, Flutter, Unity, Xamarin payloads |
| PyInstaller program | extract → `.pyc` files → Python source |
| .NET single-file | unbundle → assemblies → C# |
| Firmware image | filesystem → binaries → native |
| Docker image | layers → merged filesystem → binaries |
| UPX-packed binary | unpack → detect again |

**Status (unreleased): done.** Handlers return children; each child is detected and handled in turn,
deduplicated by SHA-256 (which also stops loops), within limits on depth, files, size, total time and
time per file. **Decompile** follows the obvious main chain; **Decompile Deeply** opens everything a
handler takes. The results view shows the tree of layers. CI runs, on Windows, macOS and Linux: an
NSIS installer down to C#, an electron-builder-style installer down to its `app.asar`, a tar.gz
holding a 7z holding a JAR, a UPX-packed program, and an Inno Setup installer and an MSI built on
Windows. Not built yet: the JavaScript, Python, APK-payload, firmware and Docker chains, which need
their handlers first.

## Phase 4. Coverage, in order of value

| Order | Target | Tool | Why here |
|---|---|---|---|
| 1 | .NET (`.exe`, `.dll`) | ILSpyCmd | A large share of Windows software, and the output is close to the original C#. Biggest gain for the least work |
| 2 | Java and Android, properly | JADX with resources, Vineflower, CFR; decode the binary manifest | Handlers exist; they need Phase 1 |
| 3 | JavaScript | Source-map rebuild first, then webcrack and wakaru, with a formatter as the floor | Run webcrack in its own Node process so the native module problem goes away |
| 4 | Python | PyInstaller extraction, then PyLingual for new versions and pycdc for old | Very common in tools and malware |
| 5 | WebAssembly | wabt (`wasm-decompile`, `wasm2wat`) | Small, permissive, already pinned in the manifest |
| 6 | Installers and archives | 7-Zip covers most; lessmsi, innoextract | Feeds Phase 3 |
| 7 | React Native, Flutter, Unity, Xamarin | hermes-dec, blutter, Cpp2IL or Il2CppDumper, AssetRipper | Most mobile apps and games are one of these, and JADX alone shows almost nothing for them |
| 8 | Lua, Flash, Ethereum bytecode | unluac and a LuaJIT decompiler, JPEXS, heimdall | Ethereum was in the original tintinweb extension and was dropped |
| 9 | Deobfuscation | de4dot (.NET), a Java deobfuscator, JADX `--deobf` | Turns unreadable output into readable output |
| 10 | Firmware, disc images, containers | unblob or binwalk 3, UEFITool | Feeds Phase 3 |

**Status (0.3.0):** items 1 (.NET with ilspycmd, including ReadyToRun and single-file apps), 2 (JADX
with resources and the decoded manifest, Vineflower by default, CFR as fallback) and 5 (WABT
`wasm-decompile` and `wasm2wat`) are done and run in CI on three systems.

**Status (unreleased):** item 3 (JavaScript) is done: source-map rebuild first (inline, linked,
`<file>.map`, maps inside webpack's `eval` modules, index maps), then webcrack in its own process
with a QuickJS sandbox, Decompilator's own Metro and esbuild splitters, and js-beautify as the floor.
wakaru was not added: its last release is from July 2024 (0.x), it brings a large dependency tree,
and it does not decode obfuscated strings; webcrack covers unbundling and deobfuscation. Rollup and
other scope-hoisted bundles cannot be split back into modules without a source map; the result says
so. CI checks it on webpack 5, esbuild, Rollup and javascript-obfuscator output; webpack 4,
Browserify and Metro only on hand-written files in their shapes.

**Status (unreleased):** item 6 is done: 7-Zip 26.06 (NSIS, 7z, RAR, CAB, compressed files, tar, ISO,
deb, rpm and more; MSI outside Windows), innoextract 1.9 (Inno Setup up to 6.1; Windows and Linux),
lessmsi 2.12.10 (MSI on Windows) and UPX 5.3.1 (`upx -d`), all downloaded on first use. Not built:
WiX Burn bundles; innoextract has no macOS build and reads no installer newer than Inno Setup 6.1.

**Status (unreleased):** item 7 is done, partly with other tools than the ones named: Hermes bytecode
is disassembled by Decompilator itself (versions 59 to 99, from Hermes' own opcode lists), Unity
IL2CPP goes through Cpp2IL 2022.1.0-pre-release.21 and ILSpy with method addresses for Ghidra, .NET
for Android assembly stores are unpacked in TypeScript for ILSpy, Flutter apps get versions, libraries
and strings, and UnityFS asset bundles are listed and unpacked. Not built: blutter (built per Dart
version) and AssetRipper (GPL; asset objects are not read). Tested in CI on real files: Hermes, the
IL2CPP games, a Flutter and a .NET for Android app; the rest on synthetic files.

**Status (unreleased):** item 4 is done with pycdc, not PyLingual. PyInstaller programs (2.0 to 6.x,
one-file and one-folder, Windows, Linux, macOS and `.app`; encrypted modules of PyInstaller 3 to 5
decrypted with the key the program carries) and py2exe programs are unpacked by Decompilator's own
reader, with no Python needed, and their modules decompiled with pycdc and pycdas (built here from
commit b4289760, downloaded on first use); `.pyc`, zip applications, eggs, wheels and cx_Freeze
libraries too. This is also Phase 3's PyInstaller chain, in one step. CI builds a program with
PyInstaller 6 on Python 3.8, 3.11 and 3.13 on three systems, PyInstaller 5 with `--key` on 3.10,
PyInstaller 6.22 on 3.14, py2exe on Windows, Nuitka and Cython on Linux. pycdc is good up to 3.8,
fair on 3.9 and 3.10 and weak on 3.11 to 3.13; it cannot read 3.14, which gets an outline. Not done:
PyLingual (it needs Python, PyTorch and its models, or a web service), decompyle3 (needs Python,
stops at 3.8), unpacking Nuitka's one-file payload.

**Status (unreleased):** item 8 is done: Lua 5.1 to 5.4 with unluac, LuaJIT with LuaJIT Decompiler
v2 (Windows only; a bytecode listing elsewhere), Flash SWF with JPEXS FFDec, Ethereum bytecode with
heimdall on all three systems (its Windows build made in this repository's CI), and, beyond the
table, compiled AutoIt scripts with a built-in port of autoit-ripper. Each is tested in
`bytecode.yml` on files compiled in CI by the real compilers. ljd, the other LuaJIT decompiler, was
left out because it is Python.

**Status (unreleased):** item 9 is done for .NET and JADX. Detection reads the assembly's metadata
and names ConfuserEx (with its version), Dotfuscator, .NET Reactor, SmartAssembly, Babel and
Eazfuscator.NET from their marks, or reports machine-made names. On Windows, de4dot 3.2.0 (the
maintained fork; GPL-3, run as a separate program, static string decryption only) cleans the
assembly before ILSpy; on macOS and Linux ILSpy decompiles it as it is, with the obfuscator named.
JADX `--deobf` is offered as **Decompile With…** → *JADX with renaming*. CI obfuscates a C# program
with ConfuserEx 1.6.0 and builds a JAR with obfuscator-style names. Not done: a separate Java
deobfuscator (java-deobfuscator needs a configuration naming the obfuscator's transformers, so it
cannot run unattended), de4dot outside Windows, and virtualising protectors, whose code cannot come
back.

## Phase 5. Native code: quality, not just coverage

Native binaries are the hard case and where the output is weakest. One big `.c` file is not enough.

- **Keep Ghidra running.** Starting it costs tens of seconds each time. Run one PyGhidra process per
  session, keep the analysed project in the cache, and ask it for one function at a time. List the
  functions at once; decompile a function when it is opened.
- **Split the output**: one file per function, plus an index, the strings, imports, exports and a call
  list. Open the entry point first.
- **Use what the binary offers**: debug symbols (PDB, DWARF), C++ class recovery from RTTI,
  Objective-C and Swift metadata, signature libraries for known library code.
- **Language-aware help**: Go symbol recovery (GoReSym) before decompiling, Rust and Swift name
  demangling.
- **A second opinion**: where a licence exists, IDA or Binary Ninja; otherwise angr or rizin with its
  Ghidra plugin. Show two decompilers side by side for one function.
- **Give each function a time limit**, and report the ones that failed.

**Status (Unreleased):** the output is split (one C file per function in folders by class or
namespace, an index, strings, imports, exports, sections and a call graph; `main` opens first) and
each function has a 60-second limit, with failures marked in the index. Ghidra analyses a program
once and keeps the project; one Ghidra process per program stays open while you work, and functions
past the first 30 seconds are decompiled when opened. C++ classes come back from RTTI when there is
no debug information, Rust names are demangled (without crate hashes), and Go names come back even
from a stripped program: Ghidra's own Go analysis covers Go 1.15 to 1.26, and for anything it leaves
unnamed (CI builds with Go 1.27) Decompilator reads the names from the program's pclntab itself, so
GoReSym (archived) is not needed. MSVC's incremental-link stubs are looked through: `main` opens the
real function, and callers and callees skip the stubs. The AI tools can list, decompile, rename
and cross-reference functions in the same session.

RetDec 5.0 was tried on the same gcc programs and is not shipped: it finished each in about a second,
but kept C++ names mangled, wrote floating-point code as assembler calls, has had no release since
2022, publishes no checksum and weighs 190 MB. Not done: a second decompiler side by side (IDA,
Binary Ninja, angr), Objective-C and Swift metadata, signature libraries.

## Phase 6. AI help

- **Register the two tools that are declared**, with a confirmation step, so an agent in VS Code can
  decompile on request.
- **Add an MCP server** over the running Ghidra session: list functions, decompile one, find strings,
  follow references, rename. This lets Claude do the reverse engineering, not just read a dump. It
  is probably the feature with the most effect for the effort.
- **Clean-up pass**: suggested names for functions and variables, and a summary per function and per
  file. Always keep the raw decompiler output beside it; never replace it.

**Status (Unreleased):** an MCP server (`dist/mcp.js`) offers identify, decompile, list, read and
search over saved results, limited to `--allow` folders, with no network and untrusted output
marked. The same tools are registered in VS Code as language model tools, each call that reads a
file confirmed. The function tools (list functions, decompile one, callers and callees, strings,
rename) run over the kept-open Ghidra session (`src/core/ai/sessionAdapter.ts` over
`src/core/native/ghidraSession.ts`), in VS Code and in the MCP server; CI drives them through the
packaged server on a compiled C program (Linux). Not done yet: the clean-up pass.

## What cannot be decompiled

The extension should say so plainly, with the reason, when it meets one of these:

- **Virtualising protectors** (VMProtect, Themida). The original code is gone.
- **Encrypted iOS apps** from the App Store. They must be decrypted on a device first.
- **Python compiled to C** (Nuitka, Cython). Only native-level C comes back, not Python.
- **Ahead-of-time compiled .NET, Dart, Swift**. Native-level output, with names if metadata survived.
- **Stripped, optimised C++**. Readable logic, but no original names or types.

Naming the obstacle ("packed with Themida, cannot continue") is far more useful than "No available
handler".

**Status (unreleased):** Nuitka programs and Cython modules are detected and named, with a warning
that only native code comes back; they go to Ghidra.

## Not checked in this review

- Nothing was built or run. Items marked *expected* or *verify* need a run.
- The five plan documents were searched for coverage, not read in full.
- The tool manifest's URLs and checksums were not re-tested.

**Status (0.3.0):** the manifest was rebuilt with current releases; each hash comes from GitHub's
digest or from hashing the file and matching the vendor's own checksum. CI downloads and checks the
Java runtime, JADX, Vineflower, CFR, ilspycmd and WABT on Windows x64, macOS arm64 and Linux x64, the
.NET runtime on macOS arm64, and JDK 25 on Linux x64. The other pins (Linux arm64, macOS x64, JDK 25
outside Linux x64) were hashed the same way but are not run in CI.
