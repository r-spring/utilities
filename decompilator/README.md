# Decompilator

> Open the unopenable. Right-click a file in VS Code and decompile, unpack or
> inspect it.

Decompilator is a TypeScript rewrite of [tintinweb/vscode-decompiler] with a
much wider format scope. It was called "Decompiler Pro" until version 0.1.0.

**Status:** early, in development. Not on the VS Code Marketplace or Open VSX;
install it from source (below). A code review with the known bugs and the
roadmap is in [docs/REVIEW.md](docs/REVIEW.md). The tool-by-tool plan is in
[docs/IMPLEMENTATION_PLAN.md].

## How it works

Right-click a file in the Explorer:

- **Decompile** picks the best handler for the detected format.
- **Decompile with…** lets you choose the handler.
- **Identify File Format** shows what the file was detected as.

Output goes to an in-memory virtual filesystem (`decompilator:/`), added to
the window as a workspace folder named "🔍 Decompilator". Multi-file results
(one `.java` per class, an extracted archive tree) appear there to browse,
search and diff. A single-file result opens straight in the editor.

Format detection reads the file's magic bytes first and falls back to its
extension. Decompile commands are turned off in untrusted workspaces.

## What works today

No extra tools needed:

| Format | Handler |
|---|---|
| Chrome / Edge extensions: `.crx` (CRX2 and CRX3), `.nex` | built-in CRX parser |
| `.vsix`, `.xpi`, `.msix` / `.appx` / `.appxbundle`, `.zip` | ZIP extraction (fflate) |
| `.jar`, `.apk`, `.aab` as archives | ZIP extraction (see the Java note below) |

Needs a tool you install yourself:

| Format | Handler | What you need |
|---|---|---|
| `.class`, `.jar`, `.apk`, `.aab`, `.dex` | JADX, Vineflower, CFR | Java 17+ (`decompilator.java.path`, `JAVA_HOME` or `PATH`) and the tool's JAR placed at `<extension global storage>/toolchain/<jadx\|vineflower\|cfr>/<same>.jar` |
| PE / DLL / EXE, ELF, Mach-O | Ghidra (headless) | Ghidra installed; set `decompilator.ghidra.path` to `support/analyzeHeadless` (`analyzeHeadless.bat` on Windows), or have `ghidraRun` on `PATH` |

Java note: the automatic tool download is not wired up yet, so the JAR has to
be dropped in by hand. When Java is found, a `.jar` or `.apk` goes to a Java
decompiler first; if its JAR is missing that fails. Use **Decompile with…** and
pick "Extract ZIP container" to just browse the archive.

Written but not reachable yet:

- **Electron `.asar`** (`@electron/asar`) and **JavaScript deobfuscation**
  (webcrack) have handlers, but format detection has no rule for `.asar` or
  `.js` files yet, so neither is ever chosen.

Not built yet (planned, tier by tier): .NET (ILSpyCmd), IDA Pro, Binary Ninja,
Python and Lua bytecode, WebAssembly, MSI / NSIS / Inno Setup installers,
firmware, disc images and containers. Some of these are already detected, but
no handler exists for them, so you get "No available handler".

## Commands and settings

| Command | Does |
|---|---|
| Decompilator: Decompile | Decompile the selected file(s) |
| Decompilator: Decompile with… | Pick a handler, then decompile |
| Decompilator: Identify File Format | Show the detected formats and their confidence |
| Decompilator: Install/Update Toolchain | Placeholder: shows a message only |
| Decompilator: Show Output Channel | Open the "Decompilator" log |

Decompile and Identify File Format are on the right-click menu only, not in
the Command Palette.

Settings in use: `decompilator.java.path`, `decompilator.ghidra.path`. The
other `decompilator.*` settings (toolchain download, IDA / Binary Ninja /
Python paths, preferred handlers, AI, security, logging) are declared for
later work and have no effect yet.

The two AI tools (`decompilator_decompile`, `decompilator_detectFormat`) are
declared in `package.json` but not registered in code yet.

## Install from source

```powershell
git clone https://github.com/r-spring/decompilator.git
cd decompilator
npm install              # add --omit=optional if you don't have the VS C++ build tools
npm run build
code .                   # then press F5 ("Run Extension") to open a test window
```

`--omit=optional` skips webcrack, whose `isolated-vm` dependency needs a C++
toolchain to build. Packaging a `.vsix` with `vsce` also needs an icon at
`media/icon.png`, which is not in the repository yet.

## Architecture in 30 seconds

```
right-click   →  detect(uri) returns ranked FormatMatch[]
              →  registry.candidatesFor(format[0].id)
              →  first handler whose `available()` resolves true
              →  Handler.run(ctx) writes into DecompilerFsProvider
              →  result.primaryUri opens in editor, or the
                 "🔍 Decompilator" workspace folder reveals the tree
```

The Handler interface is in [src/dispatcher/types.ts](src/dispatcher/types.ts).
Adding a tool is one handler file plus one `registry.register(...)` line in
[src/handlers/index.ts](src/handlers/index.ts).

## License and credit

MIT. Built on the ideas of [tintinweb/vscode-decompiler] by tintinweb. It
wraps many third-party tools, each under its own license; see
[docs/THIRD_PARTY_LICENSES.md]. GPL-licensed tools (pycdc, pylingual,
pyinstxtractor-ng, dnSpyEx, qemu-img and others) are run as separate processes
only; no GPL code is linked into this extension.

[tintinweb/vscode-decompiler]: https://github.com/tintinweb/vscode-decompiler
[docs/IMPLEMENTATION_PLAN.md]: docs/IMPLEMENTATION_PLAN.md
[docs/THIRD_PARTY_LICENSES.md]: docs/THIRD_PARTY_LICENSES.md
