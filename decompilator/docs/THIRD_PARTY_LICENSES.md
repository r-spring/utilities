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
CRX, asar, tar, Android binary XML and source maps are read by its own code.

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

The Java runtimes are GPL with the Classpath Exception. Decompilator only starts
them as programs (`java -cp <tool>.jar ...`); it does not link to them, and it
never ships them.

## Tools the user installs

| Tool | License | Why user-supplied |
|---|---|---|
| Ghidra | Apache-2.0 | about 570 MB; installed from https://github.com/NationalSecurityAgency/ghidra/releases. Decompilator downloads only the JDK it needs |

## How we comply

- **Apache-2.0 / MIT**: each tool is downloaded unchanged from its publisher, with
  its own license files inside the archive; nothing is redistributed by this
  extension.
- **GPL-2.0 with Classpath Exception (Temurin)**: downloaded unchanged from
  Adoptium's releases and run as a separate program.
- **Libraries bundled into the JavaScript worker (MIT, Apache-2.0, ISC)**: each
  package's licence text ships in `dist/jsworker.LICENSES.txt`, written by the
  build from the packages that actually went into the bundle.

If you spot a license issue, please open an issue.
