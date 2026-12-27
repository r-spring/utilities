# Changelog

## 0.7.0 (2026-12-27)

- **Verified Rust engine (`Decompilator-RS` 0.1.0) thin wrapper.** Right-click any
  file or use the Command Palette to run formally verified (Kani + Verus) Rust
  static analysis via pinned, SHA-256-verified `decompilator-rs` downloads (or
  a local binary on `PATH` / `decompilator.rustEngine.path`):
  - **Decompilator: Open Deeply (Verified Rust Engine)** (`decompilator.rust.open`)
    — deep recursive unpacking, Electron/JS architecture map (`ARCHITECTURE.md`),
    and safe path/budget enforcement.
  - **Decompilator: Inspect with Verified Rust Engine…** (`decompilator.rust.inspect`)
    — PE/ELF/Mach-O hardening & metadata (ASLR, DEP, CFG, RELRO, Go BuildInfo,
    FairPlay), safe AI model scanning (GGUF, safetensors, static Python pickle
    opcode safety), Electron fuses, Bun/Deno/Node SEA detection, JS/Electron
    architecture graphs, SQLite, CRX, ASAR, and Godot PCK headers.
  - **Decompilator: Compare Two Targets (Verified Rust Engine)** (`decompilator.rust.diff`)
    — structural binary and archive diffing.
  - **Decompilator: Verified Rust Engine Doctor** (`decompilator.rust.doctor`)
    — inspect engine version and detected reverse-engineering tools.
- **Decompile All Functions.** A new action on a native program decompiles every
  function, so that you can search all of it. It runs many decompilers side by
  side; you can keep reading, cancel it, and go on later. Functions that need
  more than a minute are tried again at the end, with up to ten minutes each.
  Progress is saved every minute, so an interrupted run loses nothing. AI agents
  get it as `decompile_all_functions`.
- **A quick look at large programs.** A program of 20 MB or more opens after a
  lighter analysis, while the full one runs in the background and then replaces
  the result. Names you gave to functions are kept. The setting
  `decompilator.quickLook` turns it off, or on for every program.
- **C++ classes in Windows programs come quickly and reliably.** Decompilator now
  reads them from the program's own type tables, in seconds. Ghidra's own class
  recovery could use up its whole time limit on a program with many classes and
  name nothing; it now gets no more time than the analysis took, and ten minutes
  at most. Programs in which several classes have one name (lambdas, mostly) no
  longer stop it.
- **You see what Ghidra is doing**: the step, how long it has taken, and how many
  functions are found so far, instead of "this can take minutes".
- **Ghidra uses more of a large computer**: many decompilers at once, and up to
  16 GB of memory when that much is free (it was 4 GB).
- Writing the result of a program with many functions is much faster, and its
  `index.md` lists the first 5,000 functions; `functions.tsv` has them all.

## 0.6.0 (2026-12-27)

- **A launcher sends you to the real program.** Many Windows applications are a
  small `.exe` that only starts a large DLL next to it. Decompilator now says so
  and offers to decompile that DLL, in a message and in the results view.
- **Windows programs without symbols open at their own main function.** It is
  found through Microsoft's startup code (Visual Studio 2015 and newer) and named
  `main`, `wmain`, `WinMain` or `wWinMain`. Before, the startup code opened.
- **C++ class names come back when the program's PDB is missing**, which is the
  case for most released programs. They were skipped whenever a program named a
  PDB, even one that was not there. This step now has its own time limit, so it
  cannot cost you the finished analysis of a large program.
- `imports.txt` names the library of an imported C++ method, not its class.
- A missing PDB is a note, no longer a warning on every result.

To get this for a program you opened before, use **Decompile Again**.

## 0.5.2 (2026-12-26)

- Security updates. The server for AI agents ships a newer `fast-uri`, which fixes
  known flaws in how it reads web addresses, and the JavaScript worker ships newer
  Babel packages. The tools used to build and test Decompilator are updated too.

## 0.5.1 (2026-12-24)

- **Saying no to a tool is no longer remembered as the result.** Cancelling the
  question about a JAR's decompiler opened the bare archive and saved that, so
  **Decompile** never offered the decompiler for that file again. Now it says why
  you see only the archive, and asks again the next time. The same goes for a
  result made while a tool was missing. Results saved by earlier versions heal
  by themselves.
- **Installers made with newer versions of Inno Setup open** (Windows). They are
  unpacked by innounp, up to Inno Setup 7.1.1, with the setup script rebuilt.
  Before, only versions up to 6.1 worked. The names inside are checked first: an
  installer that would write outside the result folder is refused.
- An Inno Setup installer that cannot be unpacked no longer leads to the large
  Ghidra download, which could show only Inno Setup's own code. **Decompile
  With…** still offers Ghidra.
- .NET libraries with precompiled code (ReadyToRun), such as Microsoft's own, are
  no longer called C++/CLI.

## 0.5.0 (2026-12-24)

- **One page for the tools.** **Decompilator: Manage Tools** now opens a page
  that starts from what you want to open. For each kind of file it says which
  tools open it, what they do, who made them, their size, licence, address and
  checksum, and what still works without them. Tick what you want and press
  Install once, or tick nothing at all.
- **A "Get started" page** opens after installing. Choosing tools is its first
  step.
- **One question instead of two.** When a file needs a tool that is not there,
  the download and the run are asked about together. **Choose Tools…** in that
  question opens the page with the tool ticked, and offers the file again when
  it is installed.
- Tools installed on the page run without a question each time. A tick box on
  the page turns that off, and **Forget Always-Allowed Tools** undoes it.
- The Decompilator view has a button for the tools.
- **Decompile Deeply** opens the readable version of a minified script. When
  an archive's main file was one, it used to open the script as it was.

## 0.4.2 (2026-12-24)

- A new icon and a new README, for GitHub and the store pages, with pictures.
- The long format tables, the reference for tools, commands and settings, the
  guide for AI agents and the notes for developers moved, unchanged, to
  [docs/](https://github.com/r-spring/decompilator/tree/main/docs).
- Nothing in how the extension works changed.

## 0.4.1 (2026-12-11)

- The extension's code is no longer minified: `dist/` reads as it was written.
  The VS Code Marketplace refused 0.4.0 (which is on Open VSX) as "suspicious
  content" without saying why, and code that reads as written is less likely
  to look obfuscated to a malware scan. Nothing else changed.

## 0.4.0 (2026-12-11)

Many more formats, still with nothing to set up.

### JavaScript

- **JavaScript works from the installed extension, with nothing to set up.**
  webcrack 2.16.0 is bundled into its own worker (`dist/jsworker.js`), which
  runs in a separate process on VS Code's runtime. webcrack's native sandbox
  (`isolated-vm`) is replaced by QuickJS compiled to WebAssembly: an
  obfuscator's string decoder, the only code that has to run, gets no file
  system, network or Node.js access, 256 MB of memory and 10 seconds per call.
- **Source maps first.** An inline map, the map the file names, `<file>.map`
  next to it, the maps inside webpack's `eval` modules, and `.map` files on
  their own give back the original files under their original names in
  `sources/` (index maps too). `webpack://`, `webpack-internal://`, `ng://`,
  `file://` and absolute paths are cleaned, and `..` can never leave the output
  folder. Files a map lists without their content are named in
  `sources-missing.txt`; a map on a web server is named, not downloaded. When
  the map holds every file, the bundle itself is not processed.
- **Bundles split into modules:** webpack 4 and 5 (main files and chunks) and
  Browserify by webcrack; Metro (React Native, plain JavaScript) and esbuild by
  Decompilator. Modules are named by path when the bundle records one, by id
  otherwise. Rollup and other scope-hoisted output stays one readable file, and
  the result says why. webpack's `eval` devtools are turned back into code.
- **Obfuscator names** like `_0x1a2b` are renamed to short descriptive ones;
  other names are kept.
- **A floor:** when deobfuscating fails, runs out of memory or the file is over
  20 MB, js-beautify formats it instead. **Pretty-print JavaScript** (Decompile
  With…) only formats.
- `RECOVERY.md` in every JavaScript result says what came back, what did not,
  and why.
- Detection: source maps (also as `.json`), Metro bundles (`.bundle`,
  `.jsbundle`, any name), esbuild's path comments, minified webpack runtimes, and
  inline maps longer than the 64 KiB detection reads.

### Files inside files, installers and archives

- **Files inside files, in layers.** **Decompile** now also follows the obvious
  main chain (the program inside a UPX packer, the `app.asar` of an Electron app
  or electron-builder installer, the only file in an archive). The new command
  **Decompile Deeply (Look Inside Everything)** unpacks or decompiles everything
  inside, layer by layer, and opens the most interesting result first. Files
  that are only data (images, fonts, media, text, `node_modules`, runtime
  libraries) are counted, not opened; native code inside other files goes to
  Ghidra only with `decompilator.deep.decompileNativeCode`.
- **Each layer is saved by its own SHA-256**: the same file found twice is
  decompiled once and linked, which also stops loops. Limits on depth, files,
  size, total time and time per file (`decompilator.deep.*`) stop archive bombs
  and huge trees, and the result names the limit that was hit. Cancelling stops
  the run between layers and inside a tool.
- **The Decompilator view shows a tree of layers** with a status icon on each
  (done, from cache, linked, failed, not set up, declined, limit, timeout); any
  layer opens, and Show Run Details lists what was opened and what was left
  alone, with the reason.
- **Installers and archives** with tools downloaded on first use, pinned by URL,
  size and SHA-256: 7-Zip 26.06 (NSIS installers, 7z, RAR, CAB, gzip, bzip2, xz,
  zstd, tar, ISO, deb, rpm, cpio, SquashFS; MSI outside Windows), innoextract 1.9
  (Inno Setup up to 6.1, Windows and Linux), lessmsi 2.12.10 (MSI with real
  names, Windows). Encrypted archives get a clear message instead of a password
  prompt.
- **UPX**: programs packed with UPX are unpacked with UPX 5.3.1 (`upx -d`),
  detected again and decompiled as what they are. UPX publishes no macOS build;
  there the message says `brew install upx`.
- **Electron apps**: the program next to `resources/app.asar` (or
  `resources/app/`) is recognised as an Electron app and opens its app code.
- New settings `decompilator.sevenZip.path`, `upx.path`, `innoextract.path`,
  `lessmsi.path`, and `decompilator.deep.maxDepth`, `maxFiles`, `maxSizeMB`,
  `maxMinutes`, `maxMinutesPerFile`, `decompileNativeCode`.
- The toolchain unpacks `.tar.xz` downloads with its own xz decoder.

### AI agents

- **MCP server for AI agents.** `dist/mcp.js` in the extension folder gives
  Claude Code, Codex or any MCP client seven tools: identify, decompile (nested
  layers, or all of them with `deep`), list results, list a result's files, read
  a file in pages, search (text or regex) and tool status. It reads only under
  the `--allow` folders, never downloads or touches the network, shares the
  extension's tools and saved results, caps every answer, and marks everything
  taken from the analysed file as untrusted data. It bundles the MCP TypeScript
  SDK (MIT) and its dependencies, in `dist/mcp.js` only.
- **The same tools for agents in VS Code.** Registered as language model tools
  (`decompilator_identify`, `decompilator_decompile`, ...): VS Code asks before
  each call that reads a file or a result, decompiling keeps its program and
  download prompts and is off in Restricted Mode.
  **Decompilator: Copy MCP Server Setup** copies the `claude mcp add` or
  `codex mcp add` line for your install; the setting `decompilator.ai.mcpServer`
  (off by default) also offers the MCP server to VS Code.

### Python

- **Python: PyInstaller programs** (Windows, Linux and macOS executables, one-file
  and one-folder builds, the program inside a macOS `.app`; PyInstaller 2.0 to
  6.x) are unpacked by Decompilator's own reader, with no Python needed. The
  cookie is checked field by field and also found before a macOS code signature.
  Modules come back as `.py`, the program's main script opens first, every module
  is also kept as a `.pyc` with its header rebuilt in `_bytecode/`, the other files
  go to `_files/`, and `_summary.md` lists what came back and what did not.
  Encrypted modules (PyInstaller 3 to 5, `--key`) are decrypted with the key the
  program carries (AES CFB and CTR); when it is missing, the summary says so.
- **Python: py2exe programs**: the scripts in the `PYTHONSCRIPT` resource and the
  library (beside the program or appended to it) come back the same way.
- **Python bytecode** (`.pyc`, `.pyo`), **zip applications** (`.pyz`), **eggs**,
  **wheels** and the `library.zip` of cx_Freeze: `.pyc` files are decompiled
  with pycdc (Decompyle++), downloaded on first use like the other tools, and
  pycdas writes the exact disassembly beside each file. Functions pycdc could not
  finish are marked in the file and listed in the summary; definitions it never
  reached are outlined at the end. The result says plainly how good pycdc is for
  the version: good up to 3.8, fair for 3.9 and 3.10, weak for 3.11 to 3.13, and
  3.14 gets an outline of classes, functions, names and strings. Declining the
  download still gives the unpacked files and the outlines.
- **Nuitka and Cython** binaries are named, with a plain message that they are
  machine code and only native code can come back, now also in macOS programs;
  Nuitka's one-file launcher is named as such (the program packed inside it is
  not unpacked).
- **Decompile Deeply** on a PyInstaller or py2exe program also looks through the
  files it carries (`_files/`); a wheel of plain source is looked through like
  any archive.

### Native programs

- **Ghidra downloads too.** When no Ghidra is installed, Decompilator offers the
  pinned Ghidra 12.2 release (about 570 MB) with the JDK it needs, and asks every
  time, naming the size, even with `autoDownload` on. A Ghidra you installed still
  comes first. On macOS and Linux ARM64, where Ghidra's release has no decompiler
  program, it is built once from the sources inside the release.
- **What a native program carries** is shown by Identify File Format: a PDB or
  DWARF debug information, symbols or none, C++ RTTI, Go, Rust or Swift, with
  plain notes on which names will come back. A PDB next to a Windows program is
  handed to Ghidra. On macOS, `main` is found under its own name instead of
  `entry`.
- **Native tests on three systems**: a new workflow compiles C and C++ programs with
  MSVC (with and without a PDB), clang and gcc and decompiles them with Ghidra.
- **Ghidra analyses a program once.** The analysed project is kept under the
  file's SHA-256, so opening the program again skips the analysis, and one Ghidra
  process per program stays open while you work (closed after 10 minutes unused
  and with the window). It answers over standard input and output with a random
  token; nothing listens on a port.
- **Functions are decompiled when you open them.** The first run decompiles
  `main` and as many functions as fit in 30 seconds; the rest are marked
  "pending" and decompiled in seconds when their file is opened from the
  Decompilator view.
- **Better native output**: files in folders by namespace or class, each headed
  by its callers and callees, plus `sections.txt` and `callgraph.txt`. Go's
  `main.main` opens first.
- **Native function tools for agents**: `list_functions`, `decompile_function`,
  `function_xrefs`, `list_strings` and `rename_function`, in VS Code and in the
  MCP server, over the same Ghidra session as the editor.

### Mobile apps and games

- **Mobile apps and game engines.** An APK, AAB or IPA built with React Native,
  .NET for Android / MAUI, Unity or Flutter is recognised, and **Decompile** takes
  out what the app is written in and follows it: the Hermes bundle, the .NET
  assemblies, the Unity IL2CPP metadata and code, the Flutter snapshot, or the
  executable of any other iOS app (for Ghidra).
- **Hermes bytecode** (React Native): a built-in disassembler for every Hermes
  release from 0.1 (React Native 0.60) to Hermes V1, bytecode versions 59 to 99,
  with function names, strings, literals and jump labels, one file per Metro
  module. It is a disassembly, not JavaScript. CI compiles a test bundle with
  fifteen Hermes compilers from npm and disassembles each on three systems.
- **.NET for Android and MAUI**: assembly stores (`assemblies.blob`,
  `libassemblies.<abi>.blob.so`) and LZ4-packed assemblies are unpacked in
  TypeScript and handed to ILSpy. CI builds a .NET for Android app and decompiles it.
- **Unity IL2CPP** with Cpp2IL 2022.1.0-pre-release.21 (MIT), downloaded on first
  use like the other tools: **Decompile** a game's `global-metadata.dat` (or its
  APK or IPA) and Cpp2IL rebuilds the assemblies from the metadata and the native
  binary; ILSpy shows them as C# signatures, each method with its native address.
  `method-addresses.tsv` and a Ghidra script name the functions in the native
  binary. The report gives the Unity and metadata versions; encrypted metadata is
  refused with a plain message. Unity Mono games go straight to ILSpy.
- **Unity asset bundles** (UnityFS): the Unity version and the files inside,
  unpacked when the data is stored or LZ4 (LZMA bundles are listed only).
- **Flutter**: the Dart AOT snapshot in `libapp.so` or `App.framework` is reported
  with the Dart and Flutter engine versions, the snapshot hash and build flags, the
  app's Dart libraries and its strings. Dart AOT code does not turn back into Dart:
  blutter, which recovers names from it, has to be built for each Dart version
  and is not included.
- **iOS apps**: binary property lists become XML; an executable the App Store
  encrypted (FairPlay) is reported as such, since only an iOS device can decrypt
  it; unencrypted executables go to Ghidra.

### Bytecode and obfuscated code

- **Lua and LuaJIT bytecode.** Lua 5.1 to 5.4 decompile with unluac 2025.12.23
  (on Java), LuaJIT with LuaJIT Decompiler v2 on Windows. Every chunk also gets a
  listing of its functions, instructions and constants, which opens when no
  decompiler can run (LuaJIT on macOS and Linux) or the decompiler fails.
  Identify File Format names the version, the format and whether the file is
  stripped (its local names and line numbers gone for good).
- **Ethereum (EVM) bytecode**, raw or as hex text: heimdall 0.9.3 gives
  Solidity-like source on Windows, macOS and Linux; the listing splits creation
  from runtime code, decodes the compiler metadata (solc version, IPFS hash) and
  lists the function selectors, naming well-known ones. heimdall publishes no
  Windows build, so this repository's CI builds one from its 0.9.3 tag.
- **Flash SWF** (uncompressed, zlib and LZMA): JPEXS FFDec 26.6.0 decompiles
  ActionScript 1, 2 and 3; Decompilator itself lists the movie (stage, classes,
  symbols, tags), saves its images, sounds and binary data, and offers a Flash
  movie hidden in binary data as the next layer. Scaleform GFx files are
  recognised.
- **Compiled AutoIt scripts** (programs made with Aut2Exe, `.a3x` files): the
  script and the files it embeds with `FileInstall` come back, built in (a port
  of autoit-ripper). AutoIt 3.2.6 and later store tokens, so comments and layout
  are lost; code, names and strings are the original ones.
- **Manage Tools** lists unluac, LuaJIT Decompiler v2 (Windows), JPEXS FFDec,
  heimdall and Cpp2IL.
- **Obfuscated .NET assemblies.** Identify File Format names the obfuscator from
  its marks (ConfuserEx with its version, Dotfuscator, .NET Reactor, SmartAssembly,
  Babel, Eazfuscator.NET) or reports machine-made names. On Windows, de4dot 3.2.0
  cleans the assembly before ILSpy (it never runs code from the file); elsewhere
  ILSpy decompiles it as it is and the result names the obfuscator.
- **Decompile with renaming** for Java and Android: **Decompile With…** offers
  JADX with `--deobf`, which gives obfuscated names like `a` and `b` unique ones.

## 0.3.0 (2026-12-11)

Real tools, zero setup.

- **Tools download on first use.** JADX, Vineflower, CFR, ilspycmd, WABT, and a
  Java runtime (Temurin JRE 21) or .NET runtime (10.0.16) when the machine has
  none, are downloaded after one prompt that names each tool, its version, size,
  licence and host. Every download is pinned by URL, size and SHA-256 (the hash
  source is noted in `src/core/toolchain/manifest.ts`) and checked while it
  streams; a mismatch is deleted and never run. There is no switch to turn the
  check off. Installs are atomic (staging folder, then rename), guarded by a
  per-tool lock shared by every VS Code window, and marked with the version and
  hash. `decompilator.toolchain.autoDownload` skips the prompt, never the check.
- **Each tool is looked for in order:** its machine-scoped setting (used as
  given; a message says when it is too old), the usual environment variable
  (`JAVA_HOME`, `DOTNET_ROOT`, `GHIDRA_INSTALL_DIR`), `PATH`, a copy downloaded
  earlier, then the download. Java and .NET are checked for their version, not
  just found. New settings `decompilator.jadx.path`, `vineflower.path`,
  `cfr.path`, `ilspycmd.path`, `dotnet.path`, `wabt.path`; the confirm setting
  is now machine-scoped too, so no workspace can turn the prompt off.
- **New commands:** **Manage Tools** (every tool, where it was found, its
  version, or what would be downloaded; install, update, remove, show the
  folder, or point a setting at another copy) and **Clear Downloaded Tools**.
- **.NET:** assemblies become a C# project with ilspycmd (ILSpy). Single-file
  apps (`dotnet publish -p:PublishSingleFile=true`) are detected in PE, ELF and
  Mach-O hosts, unpacked into `files/`, and their own assemblies decompiled.
  ReadyToRun images are detected (the C# comes from the IL; the native code is
  ignored); mixed-mode assemblies get a warning. A plain app host is named as
  such, pointing at its `.dll`.
- **WebAssembly:** `wasm-decompile` pseudo-code opens, with the `wasm2wat` text
  format beside it. WABT is pinned at 1.0.41: 1.0.42 removed `wasm-decompile`.
- **Java:** JADX runs from the official release with the JVM options of its own
  launcher; Vineflower is the default for JAR and class files, CFR the fallback.
  A `.class` file inside its package folders is decompiled with its nested
  classes. A tool that exits non-zero after writing output is a partial success
  with a warning.
- **Ghidra (you install it):** started the way `analyzeHeadless` starts it, but
  with Java from the toolbox (a JDK 25 is downloaded for Ghidra 12.2 when none is
  found) and no shell script in between. A new Java post-script (Ghidra 12 no
  longer ships Jython) writes one C file per function, `index.md` and
  `functions.tsv` (name, address, size, status), `strings.txt`, `imports.txt`
  and `exports.txt`, and opens `main` (or `WinMain`, `DllMain`, else an entry
  point) first.
- **Detection:** `.tar.gz` reading for tool archives (pax and GNU long names;
  links become copies of files inside the archive, never real links); class
  files report their class name; a .NET bundle outranks its native host.
- **Tests:** unit tests for the toolchain (against a local HTTP server), tar
  extraction, the toolbox, the manifest and the new detectors. New CI jobs run
  the real tools on fixtures built in CI on Windows, macOS and Linux, Ghidra
  12.2 on a C program on Linux, and the extension inside VS Code on Linux.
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
