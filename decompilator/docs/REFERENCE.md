# Tools, commands and settings

## How Decompilator gets its tools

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
| Decompilator: Manage Tools | See every tool and where it was found; install, update or remove downloads |
| Decompilator: Clear Downloaded Tools | Delete every downloaded tool |
| Decompilator: Show Log | Open the "Decompilator" log |

In the Decompilator view, each result also has Open Main File, Show Run
Details, Add to Workspace (for Search), Decompile Again and Delete Result.

## Settings

| Setting | Default | Does |
|---|---|---|
| `decompilator.toolchain.autoDownload` | `false` | Download a missing tool without asking (the SHA-256 check always runs) |
| `decompilator.java.path` | empty | Java program or JDK/JRE folder |
| `decompilator.jadx.path`, `.vineflower.path`, `.cfr.path` | empty | A JAR (or JADX folder) to use instead of the download |
| `decompilator.ilspycmd.path`, `.dotnet.path`, `.wabt.path` | empty | ilspycmd, the `dotnet` program, or WABT's folder to use instead of the download |
| `decompilator.ghidra.path` | empty | Ghidra folder |
| `decompilator.sevenZip.path`, `.upx.path`, `.innoextract.path`, `.lessmsi.path` | empty | 7-Zip, UPX, innoextract or lessmsi (the program or its folder) to use instead of `PATH` or the download |
| `decompilator.deep.maxDepth`, `.maxFiles`, `.maxSizeMB` | `6`, `300`, `4096` | How deep **Decompile Deeply** goes, how many files it decompiles, how much it may write |
| `decompilator.deep.maxMinutes`, `.maxMinutesPerFile` | `45`, `20` | Time limits for one layered run and for one file in it |
| `decompilator.deep.decompileNativeCode` | `false` | Let **Decompile Deeply** send native programs found inside other files to Ghidra |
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
