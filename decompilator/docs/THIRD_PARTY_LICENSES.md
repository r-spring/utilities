# Third-Party Licenses

This extension is MIT. It runs third-party tools, each under its own license.
Every tool runs as a **separate process** (`child_process.spawn`, no shell); none
is linked into this extension, and none is shipped in the `.vsix`. Tools are
downloaded on first use, after asking, into the extension's global storage
(`<global storage>/toolchain/<tool>/<version>/`), from the URLs pinned with their
size and SHA-256 in [src/core/toolchain/manifest.ts](../src/core/toolchain/manifest.ts).
A download that does not match its pin is deleted and never run.

## In-process libraries

The packaged extension bundles no third-party library: ZIP, CRX, asar, tar and
Android binary XML are read by the extension's own code.

| Library | License | Repo | Note |
|---|---|---|---|
| webcrack | MIT | https://github.com/j4k0xb/webcrack | optional dependency, used only when running from a source checkout; not in the packaged extension |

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
| pycdc and pycdas (Decompyle++) | commit b4289760 | GPL-3.0-only | https://github.com/zrax/pycdc; built by this repository's CI from that commit and published, with the exact source, in the pre-release https://github.com/r-spring/decompilator/releases/tag/tools-pycdc-b4289760 | Python bytecode to source, and its disassembly |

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
- **GPL-3.0 (pycdc, pycdas)**: upstream publishes no binaries, so this
  repository's CI builds them from the pinned upstream commit and attaches the
  binaries, the GPL text and the corresponding source archive to the helper
  pre-release above. They run as separate programs; the extension never links or
  ships them.

If you spot a license issue, please open an issue.
