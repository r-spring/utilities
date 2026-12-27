# Tools, commands and settings

## How Decompilator gets its tools

**Decompilator: Manage Tools** opens a page with every tool, grouped by what you
want to open. For each it says what it does, who made it, its version, size,
licence, address and SHA-256, where a copy was found on your computer, and what
still works without it. Tick what you want and press **Install**. The page also
updates and removes downloads, and points Decompilator at a copy of your own.
**Clear Downloaded Tools** deletes them all.

When a file needs a tool that is not there, one question names the tool, its
version, size, licence and address. **Download and Run Once** gets it for that
file, **Download and Always Allow** also skips the question the next time, and
**Choose Tools…** opens the page with that tool ticked and offers the file again
when it is installed.

Tools installed on the page run without a question each time, unless you clear
"Run the tools I install here without asking each time" first. **Forget
Always-Allowed Tools** brings the question back.

Each download is pinned by URL, size and SHA-256 and checked while it streams; a
file that does not match is deleted and never run, and there is no switch to turn
that off.
Java (Temurin JRE 21) is downloaded only when no Java 17 or newer is found, and
the .NET runtime (10.0.16) only on macOS and Linux ARM64, where ilspycmd needs
it, when no .NET 10 or newer is found. `decompilator.toolchain.autoDownload`
skips the question (never the check).

Before downloading, each tool is looked for in order: its setting
(`decompilator.java.path`, `jadx.path`, `vineflower.path`, `cfr.path`,
`ilspycmd.path`, `dotnet.path`, `wabt.path`), the usual environment variable
(`JAVA_HOME`, `DOTNET_ROOT`), `PATH`, and a copy downloaded earlier. Versions
are checked: a Java 11 on `PATH` is skipped, and a setting that points at one
gets a message saying so.

Native programs use Ghidra. A Ghidra you installed comes first
(`decompilator.ghidra.path`, `GHIDRA_INSTALL_DIR`, or `ghidraRun` on `PATH`);
otherwise Decompilator offers to download Ghidra 12.2 (about 570 MB, about
twice that unpacked). It asks before that download every time and names its
size, even when `decompilator.toolchain.autoDownload` is on.

Licences and sources of every tool: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md). The pins: [src/core/toolchain/manifest.ts](../src/core/toolchain/manifest.ts).

## Commands

| Command | Does |
|---|---|
| Decompilator: Decompile | Decompile the selected file(s) |
| Decompilator: Decompile Deeply (Look Inside Everything) | Decompile, then every file inside, layer by layer |
| Decompilator: Decompile With… | Pick a handler, then decompile |
| Decompilator: Decompile Again (Ignore Saved Result) | Run again, replacing the saved result |
| Decompilator: Identify File Format | Show the format report |
| Decompilator: Clear Cache (Delete All Saved Results) | Delete every saved result |
| Decompilator: Forget Always-Allowed Tools | Ask again before running external tools |
| Decompilator: Manage Tools | Open the page with every tool: what it is for and where it was found; install, update or remove |
| Decompilator: Clear Downloaded Tools | Delete every downloaded tool |
| Decompilator: Show Log | Open the "Decompilator" log |

In the Decompilator view, each result also has Open Main File, Show Run
Details, Add to Workspace (for Search), Decompile Again and Delete Result; a
native program with functions not decompiled yet has Decompile All Functions.

## Settings

| Setting | Default | Does |
|---|---|---|
| `decompilator.toolchain.autoDownload` | `false` | Download a missing tool without asking (the SHA-256 check always runs) |
| `decompilator.java.path` | empty | Java program or JDK/JRE folder |
| `decompilator.jadx.path`, `.vineflower.path`, `.cfr.path` | empty | A JAR (or JADX folder) to use instead of the download |
| `decompilator.ilspycmd.path`, `.dotnet.path`, `.wabt.path` | empty | ilspycmd, the `dotnet` program, or WABT's folder to use instead of the download |
| `decompilator.ghidra.path` | empty | Ghidra folder |
| `decompilator.sevenZip.path`, `.upx.path`, `.innounp.path`, `.innoextract.path`, `.lessmsi.path` | empty | 7-Zip, UPX, innounp, innoextract or lessmsi (the program or its folder) to use instead of `PATH` or the download |
| `decompilator.deep.maxDepth`, `.maxFiles`, `.maxSizeMB` | `6`, `300`, `4096` | How deep **Decompile Deeply** goes, how many files it decompiles, how much it may write |
| `decompilator.deep.maxMinutes`, `.maxMinutesPerFile` | `45`, `20` | Time limits for one layered run and for one file in it |
| `decompilator.deep.decompileNativeCode` | `false` | Let **Decompile Deeply** send native programs found inside other files to Ghidra |
| `decompilator.quickLook` | `largePrograms` | Show a first result of a native program early and run Ghidra's full analysis in the background: programs of 20 MB and more, `always`, or `never` |
| `decompilator.backgroundAnalysisMinutes` | `360` | Time limit for that full analysis |
| `decompilator.security.confirmExternalProcess` | `true` | Ask before an external program runs, naming the tool and the file |
| `decompilator.cache.maxSizeMB` | `2048` | Size limit for saved results; the least recently used go first |
| `decompilator.processTimeoutMinutes` | `30` | Time limit for one external program |

The path settings, `autoDownload` and `confirmExternalProcess` can only be set
in user (machine) settings, never by a workspace. Decompiling is turned off in Restricted Mode, because it runs
external programs; identifying formats and viewing saved results still work.

## Saved results

Results are saved on disk, keyed by the file's SHA-256 and the handler, so the
same file opens instantly the next time, even from another folder. They are
listed in the **Decompilator** view in the Explorer, served read-only under
`decompilator:/`, and the main file (a decoded `AndroidManifest.xml`, the
extension's `manifest.json`, the Ghidra C file…) opens by itself. To search a
result with VS Code's search, use **Add to Workspace (for Search)** on it.

Detection reads the file's headers, not its name. The extension only breaks
ties, for example between two ZIP-based formats with equally strong evidence.
