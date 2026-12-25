# Third-Party Licenses

This extension is MIT. It runs third-party tools, each under its own license.
Every tool runs as a **separate process** (`child_process.spawn`, no shell); none
is linked into this extension, and none is shipped in the `.vsix`. Tools are
downloaded on first use, after asking, into the extension's global storage
(`<global storage>/toolchain/<tool>/<version>/`), from the URLs pinned with their
size and SHA-256 in [src/core/toolchain/manifest.ts](../src/core/toolchain/manifest.ts).
A download that does not match its pin is deleted and never run.

## Bundled libraries

The extension itself (`dist/extension.js`) bundles no third-party library: ZIP,
CRX, asar, tar, xz, Android binary XML and source maps are read by the
extension's own code.

Lua and LuaJIT bytecode, EVM bytecode, Flash SWF (with its LZMA compression),
compiled AutoIt scripts and .NET metadata are read by the extension's own code
too. The AutoIt reader is a TypeScript port of
[autoit-ripper](https://github.com/nazywam/AutoIt-Ripper) (MIT, Copyright (c)
2020 Michał Praszmo), including its tables of AutoIt names; its licence notice is
kept in `src/core/bytecode/autoitNames.ts` and in the bundled `dist/extension.js`.
The LZMA decoder follows the LZMA SDK's reference decoder (public domain).

### The JavaScript worker

The JavaScript worker (`dist/jsworker.js`) bundles the libraries below and runs
in its own process. The build writes the exact list, with each package's version
and licence text, to `dist/jsworker.LICENSES.txt`, which ships in the `.vsix`
next to the worker. Versions are pinned in `package-lock.json`, each with the
npm registry's SHA-512 `integrity`.

| Library | Version | License | Repo | Used for |
|---|---|---|---|---|
| webcrack | 2.16.0 | MIT | https://github.com/j4k0xb/webcrack | unpacking webpack and Browserify bundles, deobfuscating, unminifying |
| Babel: `@babel/parser`, `types`, `traverse`, `generator`, `template`, `code-frame` and helpers | 7.27 to 7.29 | MIT | https://github.com/babel/babel | reading and printing JavaScript (webcrack, the Metro and esbuild splitters) |
| `@codemod/matchers`, `@codemod/utils`, `@codemod/parser` | 1.7.1, 1.1.0, 1.4.1 | Apache-2.0 | https://github.com/codemod-js/codemod | syntax-tree patterns (webcrack) |
| debug, ms, jsesc, js-tokens, `@jridgewell/*` | 4.4.3, 2.1.3, 3.1.0, 4.0.0, 0.3.x | MIT | npm | webcrack's and Babel's own dependencies |
| picocolors | 1.1.1 | ISC | https://github.com/alexeyraspopov/picocolors | Babel's code frames |
| quickjs-emscripten-core, `@jitl/quickjs-ffi-types`, `@jitl/quickjs-singlefile-cjs-release-sync` (QuickJS by Fabrice Bellard and Charlie Gordon, compiled to WebAssembly with Emscripten) | 0.32.0 | MIT | https://github.com/justjake/quickjs-emscripten | the sandbox for an obfuscator's string decoder |
| js-beautify (the JavaScript beautifier only) | 2.0.3 | MIT | https://github.com/beautifier/js-beautify | formatting, the floor |

webcrack lists `isolated-vm` (ISC, a native module) as a dependency. It is not
bundled and never loaded: the worker gives webcrack the QuickJS sandbox instead.
`@babel/core`, which `@codemod/utils` re-exports but nothing uses, is replaced by
an empty stub in the bundle.

### The MCP server

The MCP server (`dist/mcp.js`) bundles the MCP TypeScript SDK and the libraries
it needs, listed below; CI (`.github/workflows/decompilator-ai.yml`) lists what was bundled
and fails on a licence outside MIT, ISC, BSD or Apache-2.0, or on a library
missing from this table.

| Library | License | Repo | Note |
|---|---|---|---|
| @modelcontextprotocol/sdk | MIT | https://github.com/modelcontextprotocol/typescript-sdk | the MCP server, in `dist/mcp.js` only |
| zod | MIT | https://github.com/colinhacks/zod | MCP SDK dependency (message schemas), in `dist/mcp.js` only |
| zod-to-json-schema | ISC | https://github.com/StefanTerdell/zod-to-json-schema | MCP SDK dependency, in `dist/mcp.js` only |
| ajv | MIT | https://github.com/ajv-validator/ajv | MCP SDK dependency (JSON Schema checks), in `dist/mcp.js` only |
| ajv-formats | MIT | https://github.com/ajv-validator/ajv-formats | ajv dependency, in `dist/mcp.js` only |
| fast-deep-equal | MIT | https://github.com/epoberezkin/fast-deep-equal | ajv dependency, in `dist/mcp.js` only |
| fast-uri | BSD-3-Clause | https://github.com/fastify/fast-uri | ajv dependency, in `dist/mcp.js` only |
| json-schema-traverse | MIT | https://github.com/epoberezkin/json-schema-traverse | ajv dependency, in `dist/mcp.js` only |

The Hermes opcode tables in `src/core/mobile/hermes/opcodes.ts` are generated
from Hermes' `BytecodeList.def` (MIT, Meta Platforms, https://github.com/facebook/hermes)
at the commit of each release, by `.github/scripts/hermes-opcodes.mjs`.

## Tools used only in CI

These build the JavaScript test fixtures (`test/fixtures/js`, pinned in its own
`package-lock.json`). They never ship in the `.vsix`.

| Tool | Version | License | Source |
|---|---|---|---|
| webpack | 5.113.0 | MIT | https://github.com/webpack/webpack |
| esbuild | 0.28.2 | MIT | https://github.com/evanw/esbuild |
| Rollup | 4.70.2 | MIT | https://github.com/rollup/rollup |
| javascript-obfuscator | 5.12.0 | BSD-2-Clause | https://github.com/javascript-obfuscator/javascript-obfuscator |

## Tools downloaded on first use

| Tool | Version | License | Source | Used for |
|---|---|---|---|---|
| Eclipse Temurin JRE | 21.0.13.1+2 | GPL-2.0-only WITH Classpath-exception-2.0 | https://github.com/adoptium/temurin21-binaries | runs JADX, Vineflower and CFR when no Java 17+ is installed |
| Eclipse Temurin JDK | 25.0.5.1+2 | GPL-2.0-only WITH Classpath-exception-2.0 | https://github.com/adoptium/temurin25-binaries | runs Ghidra when no suitable JDK is installed |
| JADX | 1.5.7 | Apache-2.0 | https://github.com/skylot/jadx | APK, AAB, DEX (and JAR, class) |
| Vineflower | 1.12.0 | Apache-2.0 | https://github.com/Vineflower/vineflower | JAR, WAR, class |
| CFR | 0.152 | MIT | https://github.com/leibnitz27/cfr | JAR, WAR, class (fallback) |
| ilspycmd (ILSpy) | 11.2.0.10050 | MIT | https://github.com/icsharpcode/ILSpy, packages from https://www.nuget.org/packages/ilspycmd | .NET assemblies and single-file bundles |
| .NET runtime | 10.0.16 | MIT | https://github.com/dotnet/runtime, files from https://builds.dotnet.microsoft.com | runs ilspycmd on macOS and Linux ARM64 when no .NET 10+ is installed |
| WABT | 1.0.41 | Apache-2.0 | https://github.com/WebAssembly/wabt | WebAssembly (`wasm-decompile`, `wasm2wat`) |
| 7-Zip | 26.06 | LGPL-2.1-or-later, parts BSD-3-Clause, unRAR restriction | https://github.com/ip7z/7zip (https://www.7-zip.org) | NSIS installers, MSI outside Windows, 7z, RAR, CAB, gzip, bzip2, xz, zstd, tar, ISO, deb, rpm, cpio, SquashFS. On Windows the official installer is downloaded and unpacked with 7-Zip's own `7zr.exe` (same version, LGPL-2.1-or-later) |
| UPX | 5.3.1 | GPL-2.0-or-later with the UPX exception | https://github.com/upx/upx | unpacking programs packed with UPX (`upx -d`); Windows and Linux builds (none is published for macOS) |
| innounp | 2.71.4 | GPL (upstream includes the text of version 2) | https://github.com/jrathlev/InnoUnpacker-Windows-GUI, from commit 5410e03e (its release files are replaced in place, so they cannot be pinned) | Inno Setup installers (up to Inno Setup 7.1.1), Windows only |
| innoextract | 1.9 | Zlib | https://github.com/dscharrer/innoextract (https://constexpr.org/innoextract/) | Inno Setup installers (up to Inno Setup 6.1); Windows and Linux x64 builds |
| lessmsi | 2.12.10 | MIT | https://github.com/activescott/lessmsi | MSI packages on Windows, with their real file names |
| pycdc and pycdas (Decompyle++) | commit b4289760 | GPL-3.0-only | https://github.com/zrax/pycdc; built by this repository's CI from that commit and published, with the exact source, in the pre-release https://github.com/r-spring/decompilator/releases/tag/tools-pycdc-b4289760 | Python bytecode to source, and its disassembly |
| Ghidra | 12.2 | Apache-2.0 (its GNU demangler under `GPL/`: GPL-3.0) | https://github.com/NationalSecurityAgency/ghidra | native programs (PE, ELF, Mach-O), when no Ghidra is installed; always asked about, naming its size (about 570 MB) |
| Cpp2IL | 2022.1.0-pre-release.21 | MIT | https://github.com/SamboyCoding/Cpp2IL | Unity IL2CPP games: rebuilds the assemblies from `global-metadata.dat` and the native binary (self-contained builds for Windows x64, macOS x64 and ARM64, Linux x64 and ARM64) |
| unluac | 2025.12.23 | MIT | https://sourceforge.net/projects/unluac/ | Lua 5.0 to 5.4 bytecode |
| LuaJIT Decompiler v2 | 6a8a0ce | MIT | https://github.com/marsinator358/luajit-decompiler-v2; the program is built in this repository's CI (`.github/workflows/decompilator-tools-bytecode.yml`) from that upstream commit, with a one-line fix described in `BUILD.txt`, and attached to the pre-release `tools-luajit-decompiler-v2-6a8a0ce` | LuaJIT bytecode, Windows only (upstream's own release files are replaced in place, so they cannot be pinned) |
| JPEXS FFDec | 26.6.0 | GPL-3.0-or-later (its library `ffdec_lib`: LGPL-3.0-or-later) | https://github.com/jindrapetrik/jpexs-decompiler | Flash SWF: ActionScript 1, 2 and 3 |
| heimdall | 0.9.3 | MIT | https://github.com/Jon-Becker/heimdall-rs; the Windows program is built unchanged in this repository's CI from the 0.9.3 tag and attached to the pre-release `tools-heimdall-13ae7cb` (upstream publishes no Windows build) | Ethereum (EVM) bytecode |
| de4dot | 3.2.0 | GPL-3.0-or-later (its dnlib: MIT) | https://github.com/kant2002/de4dot (the maintained fork; https://github.com/de4dot/de4dot is archived) | cleaning obfuscated .NET assemblies before ILSpy, Windows only (the .NET Framework 4.8 build) |

The Java runtimes are GPL with the Classpath Exception. Decompilator only starts
them as programs (`java -cp <tool>.jar ...`); it does not link to them, and it
never ships them.

## Tools the user may install instead

A Ghidra the user installed (`decompilator.ghidra.path`, `GHIDRA_INSTALL_DIR` or
`PATH`) is used before the download.

## Used only by the tests in CI

Never shipped and never committed; each is fetched by a workflow:

| What | License | Used for |
|---|---|---|
| Hermes compilers from npm (`hermes-engine`, `react-native`, `hermes-compiler`) | MIT | compiling the Hermes test bundles (`test/fixtures/mobile/hermes.sh`) |
| Flutter SDK 3.50.3, pinned by SHA-256 | BSD-3-Clause | building the Flutter test app (`test/fixtures/mobile/flutter.sh`) |
| .NET SDK with the Android workload | MIT | building the .NET for Android test app |
| Two small Unity games from Cpp2IL's test files, at a pinned commit, checked by size and git blob hash | in Cpp2IL's repository (MIT) | the Cpp2IL integration test (`test/fixtures/mobile/unity.sh`) |

## How we comply

- **Apache-2.0 / MIT**: each tool is downloaded unchanged from its publisher, with
  its own license files inside the archive; nothing is redistributed by this
  extension.
- **GPL-2.0 with Classpath Exception (Temurin)**: downloaded unchanged from
  Adoptium's releases and run as a separate program.
- **Libraries bundled into the JavaScript worker (MIT, Apache-2.0, ISC)**: each
  package's licence text ships in `dist/jsworker.LICENSES.txt`, written by the
  build from the packages that actually went into the bundle.
- **LGPL-2.1 (7-Zip)**: downloaded unchanged from the 7-Zip releases on GitHub
  and run as a separate program; its licence file (`License.txt`) comes with it.
  7-Zip's RAR code carries the unRAR restriction: it may be used to unpack RAR
  files, never to rebuild the RAR compressor. Decompilator only unpacks.
- **GPL-2.0 with the UPX exception (UPX)**: downloaded unchanged from the UPX
  releases and run as a separate program (`upx -d`); never linked or shipped.
- **Zlib (innoextract)**: downloaded unchanged; its licence files are in the
  archive.
- **GPL-3.0 (pycdc, pycdas)**: upstream publishes no binaries, so this
  repository's CI builds them from the pinned upstream commit and attaches the
  binaries, the GPL text and the corresponding source archive to the helper
  pre-release above. They run as separate programs; the extension never links or
  ships them.
- **Ghidra's native helpers**: Ghidra's release carries its decompiler and GNU
  demangler (GPL-3.0) for Windows x64 and Linux x64 only. On macOS and Linux ARM64
  Decompilator compiles both, unchanged, from the sources inside the downloaded
  release, on the user's machine; they stay in the tool folder, run as separate
  programs started by Ghidra, and are never shipped.
- **GPL (innounp)**: downloaded unchanged from its own repository on GitHub, which
  also holds its source, and run as a separate program; never linked or shipped.
- **GPL-3.0 (de4dot)**: downloaded unchanged from the fork's release on GitHub and
  run as a separate program, with `--strtyp static` so it never runs code from the
  analysed file; never linked or shipped.
- **GPL-3.0 (JPEXS FFDec)**: downloaded unchanged from the JPEXS release on
  GitHub and run as a separate Java process (`java -jar ffdec.jar`); never
  linked or shipped.
- **MIT, built here (LuaJIT Decompiler v2, heimdall on Windows)**: built in this
  repository's public CI from the named upstream commit; each zip carries the
  upstream `LICENSE.txt` and a `BUILD.txt` naming the source and any change.

Used only in CI, never shipped or downloaded by the extension: the Lua and
LuaJIT interpreters, solc and Haxe, which compile the bytecode test files;
AutoIt (freeware; its licence allows copying it and freely distributing compiled
scripts), whose Aut2Exe compiles the AutoIt test programs; and ConfuserEx 1.6.0
(MIT), which obfuscates the .NET test program.

If you spot a license issue, please open an issue.
