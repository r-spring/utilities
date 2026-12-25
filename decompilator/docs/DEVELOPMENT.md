# Development

## Build from source

```powershell
git clone https://github.com/r-spring/utilities.git
cd utilities/decompilator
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
  markers. CI runs them on Windows, macOS and Linux. Native programs have their
  own workflow (`.github/workflows/decompilator-native.yml`): C and C++ test programs built
  with MSVC, clang and gcc, decompiled with Ghidra on all three.
- Layer tests (`test/integration/layers.itest.ts`, workflow `layers.yml`): an
  NSIS installer holding a .NET DLL, decompiled to C#; an Electron-style
  installer followed to its `app.asar`; a tar.gz holding a 7z holding a JAR;
  a UPX-packed C program; an Inno Setup installer and an MSI built on Windows.
  The fixtures are built in CI; the tests run on Windows, macOS and Linux.
- Mobile tests (workflow `mobile.yml`): a test bundle compiled by fifteen
  Hermes compilers from npm (bytecode 59 to 99) and disassembled; two Unity
  IL2CPP games from Cpp2IL's test files (Unity 2019.4 and 2022.3) read with the
  real Cpp2IL and ILSpy, then (on Linux) the Ghidra script that names the 2019
  game's native functions, run with Ghidra 12.2; a Flutter app and a .NET for Android app built in CI
  from `test/fixtures/mobile/` and decompiled. Windows, macOS and Linux.
- Bytecode tests (`test/integration/bytecode.itest.ts`, workflow `bytecode.yml`):
  Lua 5.1 to 5.4 and LuaJIT compiled from the same script, plain and stripped;
  a Solidity contract compiled with solc; Flash movies compiled with Haxe in all
  three compressions; AutoIt scripts compiled with AutoIt's own Aut2Exe (3.3 and
  3.2) on Windows. Each is decompiled with the downloaded tool on Windows, macOS
  and Linux and checked for the original names and strings.
- Python integration tests (`.github/workflows/decompilator-python.yml`): a small program
  built in CI by `test/fixtures/python/build.sh` with PyInstaller, py2exe,
  Nuitka and Cython on several Python versions, decompiled with the downloaded
  pycdc; the job summary lists, for every name, whether it came back as source,
  outline or disassembly.
- Extension-host test (`npm run test:exthost`): a real VS Code runs Decompile on
  a CRX and a JAR and reads the result back from `decompilator:/`, Decompile
  Deeply on a zip holding a JAR, and opens the tools page (Linux in CI).
- JavaScript (`.github/workflows/decompilator-js.yml`): webpack 5, esbuild, Rollup and
  javascript-obfuscator build fixtures from `test/fixtures/js/src` in CI. With the
  worker taken from the packaged `.vsix`, unpacked outside the repository, each
  kind of source map must give back the original files byte for byte, the bundles
  must split into modules, and the obfuscated strings must come back; on Windows,
  macOS and Linux, and in a real VS Code running the `.vsix` on Linux.

CI also runs `npm run typecheck`, `npm run lint`, the build and `vsce package`
on Windows, macOS and Linux.

## Pictures

The README's pictures are taken by `.github/workflows/decompilator-preview.yml`: a real VS Code on
Linux opens the tools page and decompiles small apps built from
`.github/preview/samples`. The banner is
`media/readme/banner.html`, photographed 1280 by 400 pixels at a scale of 1.25.

## Architecture in 30 seconds

```
src/core     no VS Code imports; also usable from tests or a CLI
  detect/      headers -> ranked FormatMatch[] with label and details
  dispatcher   candidates by format and priority; available()? confirm? run;
               fall back to the next handler; record every attempt
  handlers/    each writes into a real output folder
  archive/     streaming ZIP / tar.gz / asar / CRX readers with limits, AXML decoder
  js/          source maps: find, parse, rebuild the original files
  toolchain/   pinned downloads, verified installs, where each tool is found;
               setup.ts and setupView.ts: what the tools page offers and says
  process/     runner with time limit, cancel, tree kill, safe .bat quoting
  cache        <global storage>/cache/<sha256>/<handler>/result.json + output/
src/vscode   commands, the results view, the read-only decompilator: file system,
             the tools page (its HTML, CSS and script are media/tools.*)
src/jsworker the JavaScript worker process (webcrack, QuickJS sandbox, splitters,
             js-beautify), bundled into dist/jsworker.js
```

The Handler interface is in [src/core/types.ts](../src/core/types.ts). Adding a
tool is one handler file plus one line in
[src/core/handlers/index.ts](../src/core/handlers/index.ts).

## Older notes

The code review that drove version 0.2.0, with the status of each bug, is in [REVIEW.md](REVIEW.md). The tool-by-tool plan is in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).
