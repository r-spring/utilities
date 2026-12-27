# What Decompilator opens

Every format, the tool that opens it, what you get, and what does not come back. The short version is in the [README](../README.md); how the tools are found and downloaded is in [REFERENCE.md](REFERENCE.md).

Every row below is checked in CI on real files (see [DEVELOPMENT.md](DEVELOPMENT.md#tests)), except what the "Not tested" lines name.

## Built in, nothing to download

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

## Java, Android, .NET and WebAssembly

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

## Native programs (Ghidra)

| Format | Tool | What you get |
|---|---|---|
| PE (EXE, DLL), ELF, Mach-O | Ghidra 11.x or 12.x, headless | One C file per function under `functions/`, in folders by namespace or class (`functions/Circle/…`), each headed by the functions that call it and that it calls; `index.md` and `functions.tsv` (name, address, size, decompile status), `strings.txt`, `imports.txt`, `exports.txt`, `sections.txt`, `callgraph.txt`. `main` (Go's `main.main`, `WinMain`, `DllMain`, else an entry point) opens first; in a Windows program without symbols it is found through Microsoft's startup code. When the program is only a launcher for a large DLL next to it, the result says so and offers that DLL. |

Ghidra needs a JDK (Ghidra 12.2 needs JDK 25); when none is found, Decompilator
downloads Temurin JDK 25 with it. Ghidra's release has its decompiler program
only for Windows x64 and Linux x64, so on macOS and Linux ARM64 Decompilator
builds it once from the sources inside the downloaded release (CI tests this on
macOS; Linux ARM64 is not tested). That needs a C++ compiler: on macOS, Apple's
command line developer tools (`xcode-select --install`). A Ghidra you installed
yourself must have it already (Ghidra's `support/buildNatives`).

A PDB next to a Windows program (under the name the program records, or
`<program>.pdb`) gives Ghidra the function names and types. **Identify File
Format** shows what a native program carries: a PDB or DWARF debug information,
a symbol table or none, C++ run-time type information, Go, Rust or Swift. Without
symbols, functions get placeholder names such as `FUN_140001000`: the logic
decompiles, the original names do not come back. Three exceptions: a C++ program's
classes come back from its run-time type information, Go programs keep their
function names even when stripped (from Go's own function table, also for Go
releases newer than Ghidra knows), and Rust names are demangled
(`hello::compute_checksum`, without crate hashes).

Ghidra analyses a program once. The analysed project is kept in Decompilator's
storage under the file's SHA-256 (the last 10 programs; **Clear Cache** deletes
them), so opening the same program again, even after a restart, skips the
analysis. While you work, Decompilator keeps one Ghidra process per program
(at most two, each closed after 10 minutes unused and when the window closes).
It talks to that process over its standard input and output with a random
token; nothing listens on a network port, and the program is only read, never
run. The first run decompiles `main` and then as many functions as fit in 30
seconds, named ones first; the rest are marked "pending" in the index and are
decompiled when you open their file from the Decompilator view. Each function
gets up to 60 seconds; the ones that fail or time out are marked in the index.
**Decompile All Functions** on the result does all of them at once, so that you
can search the whole program. You can go on reading, cancel it, and start it
again later: it goes on where it stopped.

**Quick look.** The full analysis of a large program takes long, so a program of
20 MB or more first gets a lighter one (`decompilator.quickLook`). You read that
result while the full analysis runs in the background, with its step and time in
the status bar. The quick look leaves out the analysers that refine a program,
such as those for switch statements, local variables and C++ classes, so some
functions, names and types are missing or less exact. When the full analysis is finished it
replaces the result, and names you gave to functions are kept. It is a complete
analysis from the start: the result is the same as without a quick look. You can
stop it, and start it again, from the result in the Decompilator view.

**How much of the computer it uses.** Ghidra analyses on about one processor
core; there is no way to spread one analysis over more. Decompiling functions
does spread: Decompilator runs up to 16 decompilers side by side, and leaves two
cores and the memory other programs use alone. Ghidra's memory limit is 2 GB on a
small computer, 4 GB from 16 GB up, and at most 16 GB: a quarter of all memory,
and no more than half of what is free. `GHIDRA_HEADLESS_MAXMEM` (for example
`24G`) sets it yourself.

CI compiles small C, C++, Go and Rust programs and decompiles them with the
downloaded Ghidra 12.2 on Windows (MSVC, with and without a PDB), macOS (clang)
and Linux (gcc; the download starts from an empty folder on every run). Ghidra
11.x is not tested.

Every external program runs with a time limit
(`decompilator.processTimeoutMinutes`), and cancelling stops it and everything
it started. A tool that exits with an error after writing output gives a
partial result with a warning.

## Installers, packers and archives

Installers, packers and archives, with tools downloaded on first use (each runs
as its own process):

| Format | Tool | What you get |
|---|---|---|
| NSIS installers, 7z, RAR, CAB, gzip, bzip2, xz, zstd, tar, ISO, deb, rpm, cpio, ar, SquashFS | 7-Zip 26.06 | The files inside; for an NSIS installer, the files it installs and its plug-ins (`$PLUGINSDIR/…`), not its script. A single compressed file keeps its own name. |
| Inno Setup installers | innounp 2.71.4 on Windows (made with Inno Setup up to 7.1.1); innoextract 1.9 elsewhere (up to 6.1) | The files it installs (`{app}/…`, or `app/…` with innoextract) and, on Windows, the setup script rebuilt as `install_script.iss`. innoextract is downloaded on Linux x64; on macOS run `brew install innoextract`. For newer installers there, point `decompilator.innoextract.path` at a newer innoextract. An installer nothing can unpack is not sent to Ghidra, which would show only Inno Setup's own code; **Decompile With…** still offers it. |
| MSI packages | lessmsi 2.12.10 on Windows; 7-Zip elsewhere | On Windows, the files with their real names and folders. Elsewhere, 7-Zip gives the files with the MSI's internal names (`fil…`, no folders); **Decompile Deeply** still finds the programs among them by their headers. |
| Programs packed with UPX (Windows, Linux, macOS) | UPX 5.3.1 | The program unpacked (`upx -d`), detected again and decompiled as what it really is. UPX publishes no macOS build: there run `brew install upx`. |
| Electron apps: the program next to `resources/app.asar`, or an electron-builder installer | built in | The app's `app.asar` found and opened at its main script. In an electron-builder installer, **Decompile** follows `$PLUGINSDIR/app-64.7z` to it. |

These tools are found the same way as the others (setting, `PATH`, a copy
downloaded earlier), and 7-Zip also in its usual install folder on Windows. Archives with a password are
not opened; Decompilator says so. Not tested in CI: RAR, CAB, zstd, ISO, deb,
rpm, cpio and SquashFS files; UPX on Windows and macOS programs.

## Mobile apps and game engines

Mobile apps and game engines (built in, or with tools downloaded on first use):

| Format | Tool | What you get |
|---|---|---|
| React Native: Hermes bytecode (`.hbc`, or `index.android.bundle` compiled by Hermes) | built in | A disassembly of every function with its name, strings, literals and jump labels, one file per Metro module, with `strings.txt`, `functions.tsv` and `modules.tsv`. Bytecode versions 59 to 99 (Hermes 0.1 to Hermes V1). A disassembly, not JavaScript. |
| .NET for Android and MAUI apps (`.apk`) | built in, then ILSpy | The assemblies taken out of the assembly store or `assemblies/` and unpacked (LZ4), then the app's own assemblies decompiled to C#. |
| Unity IL2CPP games: `global-metadata.dat` next to `GameAssembly.dll` or `libil2cpp.so` | Cpp2IL 2022.1.0-pre-release.21, then ILSpy | The game's assemblies rebuilt from the metadata, shown by ILSpy as C# signatures with empty bodies and each method's native address; `method-addresses.tsv` and `ghidra/ApplyIl2CppNames.java` to name the functions in the native binary; the Unity and metadata versions. |
| Flutter apps: `libapp.so` (`.apk`), `App.framework/App` (`.ipa`) | built in | The Dart and Flutter engine versions, the snapshot hash and build flags, the app's Dart libraries and packages, and the snapshot's strings. |
| iOS apps (`.ipa`) | built in, then Ghidra | The app unpacked, binary property lists as XML, the framework recognised (React Native, Flutter, Unity, .NET), the executable sent to Ghidra unless it is encrypted. |
| Unity asset bundles (UnityFS) | built in | The Unity version and the files inside, unpacked to `files/` when the data is stored or LZ4. |

What does not come back: an App Store executable is encrypted (FairPlay) and
only an iOS device can decrypt it, so Decompilator says so instead of
decompiling noise. IL2CPP keeps no method bodies, only native code, and games
that encrypt or obfuscate `global-metadata.dat` cannot be read. A Flutter
release build is Dart compiled to machine code without symbols; blutter, the one
tool that recovers names from it, has to be built for each Dart version, so it
is not included. Asset bundle objects (textures, meshes, scenes) are not read:
AssetRipper or AssetStudio, separate programs, do that. Not tested in CI on real
files (unit tests on synthetic files only): React Native, Unity and .NET apps as
APK containers other than the .NET for Android test app, AABs, IPAs and .NET iOS
apps, Unity Mono games, Unity IL2CPP on Android and iOS, Flutter on iOS, FairPlay
detection, binary property lists and asset bundles.

## Bytecode and compiled scripts

Bytecode and compiled scripts (the tools are downloaded on first use like the
others, and always from their pins):

| Format | Tool | What you get |
|---|---|---|
| Lua 5.1 to 5.4 bytecode (`.luac`) | unluac 2025.12.23 (runs on Java) | Lua source, with a listing of every function's instructions, constants and upvalues beside it. Stripped bytecode is named as such: local names and line numbers are not in the file, so they cannot come back. If unluac fails, the listing opens instead. |
| LuaJIT 2.0 and 2.1 bytecode | LuaJIT Decompiler v2 on Windows; a listing elsewhere | Lua source on Windows. On macOS and Linux, the listing: the LuaJIT decompiler used here is a Windows program. |
| Ethereum (EVM) bytecode: raw (`.bin`, `.evm`) or hex text, with or without `0x` | heimdall 0.9.3 | Solidity-like source (`.sol`), and always a listing: creation code split from runtime code, the compiler metadata decoded (solc version, IPFS or Swarm hash), the disassembly, and the function selectors with the names of well-known ones. |
| Flash `.swf`: uncompressed, zlib or LZMA | JPEXS FFDec 26.6.0 (runs on Java) | ActionScript 1, 2 and 3 under `scripts/`, opened at the document class; a listing of the movie (stage, classes, symbols, tags, which tool made it); its images, sounds and binary data under `assets/`. A Flash movie hidden in binary data (a loader) is offered as the next layer. Without FFDec, the listing and the assets. |
| Compiled AutoIt scripts: programs made with Aut2Exe (32- and 64-bit), `.a3x` | built in (a port of autoit-ripper) | The `.au3` script and every file it embeds with `FileInstall`, under `files/` and offered as the next layer, with a listing of the archive. AutoIt 3.2.6 and later store the script as tokens: code, names and strings come back, comments and layout do not. Programs from AutoIt 3.2.0 to 3.2.5 hold the script text itself. |
| Obfuscated .NET assemblies | de4dot 3.2.0, then ILSpy, on Windows; ILSpy elsewhere | **Identify File Format** names the obfuscator from its marks (ConfuserEx and its version, Dotfuscator, .NET Reactor, SmartAssembly, Babel, Eazfuscator.NET) or says the names look machine-made. On Windows, de4dot cleans the assembly first: invisible and unusable names become placeholders such as `Class0` and `method_0`, and the cleaned copy is kept under `de4dot/`. de4dot only decrypts what it can without running the program. On macOS and Linux (de4dot runs on Windows only), ILSpy decompiles the file as it is, and the result names the obfuscator. |
| Java and Android code with obfuscated names | JADX with renaming (`--deobf`), on request | **Decompile With…** → *JADX with renaming*: names like `a`, `b` and `c` get unique ones, with the old name in a comment, so the code can be searched. |

Not tested in CI: Lua 5.0; big-endian LuaJIT; Scaleform GFx movies (detected and
listed, unit-tested only); AutoIt programs packed with UPX (UPX unpacks them
first) or made with a modified AutoIt; heimdall and LuaJIT on Intel Macs and
Linux on ARM; obfuscators other than ConfuserEx on real programs (their marks are
unit-tested). Nothing here undoes a virtualising protector (VMProtect, Themida,
.NET Reactor's virtualisation): code it turned into its own bytecode does not come
back.

## Python

No Python is needed: Decompilator reads the archives itself, and pycdc
(Decompyle++) is downloaded on first use like the other tools (Windows x64,
macOS, Linux).

| Format | What you get |
|---|---|
| PyInstaller programs: Windows, Linux and macOS executables, one-file and one-folder builds, the program inside a macOS `.app` | The program's scripts and modules as `.py`, the main script opened first, each with its exact disassembly (`.dis.txt`, pycdas) beside it. `_bytecode/` holds every module as a `.pyc` with its header rebuilt, `_files/` the libraries and data, `_summary.md` what came back and what did not. Modules encrypted with PyInstaller's `--key` (versions 3 to 5) are decrypted with the key the program carries. Python's own library stays bytecode. |
| py2exe programs | The same, from the scripts inside the program and the `library.zip` beside it. |
| `.pyc` files | Source and disassembly. |
| Zip applications (`.pyz`) | Unpacked; each `.pyc` decompiled next to it (a `__pycache__` file into its package). |

How good the source is depends on the Python version, and each file says so:
pycdc does well up to Python 3.8, fairly on 3.9 and 3.10, and weakly on 3.11 to
3.13 (names, classes and signatures, but many function bodies incomplete; the
disassembly is exact). It cannot read 3.14 yet: those files are outlines of the
classes, functions, names and strings. Functions pycdc could not finish are
marked in the file and listed in `_summary.md`; definitions it never reached are
outlined at the end of the file. Comments and formatting never come back. If you
decline the download, the built-in unpacker still gives the files and outlines.

Nuitka programs and Cython modules are named, with a plain message: they are
machine code, so no Python comes back, only Ghidra's C.

CI builds the same program with PyInstaller 6.11.1 on Python 3.8, 3.11 and 3.13
(Windows, macOS, Linux; one-file, one-folder and `.app`), PyInstaller 5.13.2 with
`--key` on Python 3.10, PyInstaller 6.22.3 on Python 3.14, py2exe 0.14 on
Windows, and Nuitka and Cython on Linux, and checks that every class and
function name comes back, in the source or the disassembly. Not tested in CI:
PyInstaller 2 to 4 and Python 2 (their formats are unit-tested), eggs, wheels
and cx_Freeze libraries from real tools, Intel Macs and Linux on ARM.

Only pycdc is used. decompyle3 and uncompyle6 need a Python installation and stop
at Python 3.8, where pycdc is already good; PyLingual needs Python, PyTorch and
large model downloads, or sends the code to a web service. None of them is
zero-setup.

## Files inside files

An installer holds an archive that holds a program; an app holds a JAR that
holds a native library. Decompilator unpacks these in layers:

- **Decompile** runs one layer, plus the obvious main chain: the program inside
  a UPX packer, the `app.asar` of an Electron app, the only file in an archive.
  When there is more inside, the result says so and offers **Decompile Deeply**.
- **Decompile Deeply** opens everything inside that a handler takes, layer by
  layer, and opens the most interesting result first (readable source on the
  main chain, then the deepest). Files that are only data are counted, not
  opened: images, fonts, media, text, `node_modules`, runtime libraries
  (Chromium, .NET, Python, C runtimes, Qt), and native code unless
  `decompilator.deep.decompileNativeCode` is on.
- The same file found twice is decompiled once and linked, which also stops
  loops. Limits on depth, number of files, size, total time and time per file
  (`decompilator.deep.*`) stop a run on an archive bomb or a huge tree, and the
  result names the limit that was hit.
- The **Decompilator** view shows each run as a tree of layers with a status
  icon; any layer opens, and **Show Run Details** lists what was opened, left
  alone and why. Cancelling stops the run between layers and inside a tool.
- Each layer is saved by its own SHA-256, so a library shared by two installers
  is decompiled once.

## Known, but not opened yet

Detected, but no handler yet: WiX bundles (Burn), other disc and filesystem
images, SQLite and more. **Identify File Format** shows them with their details;
**Decompile** says no handler takes them yet.
