# Tier-1 Implementation Plan: Native binaries + .NET + Java/Android

**Scope.** This document pins every CLI, version, asset URL, and SHA-256 the
Tier-1 handlers depend on. Every fact below cites the **live source** that
produced it (a `gh release view`, a Context7 query, or a WebFetch). Anything
that could not be verified is marked `[VERIFY: …]` — never invented.

All commands were issued from the project folder
on **2026-05-17**.

---

## 1. Decision summary

| FormatId | Primary handler | Fallback(s) | Primary's repo / version / license |
|---|---|---|---|
| `pe`, `elf`, `macho`, `macho-universal`, `mz` | `native-ghidra` | `native-retdec`, `native-rizin`, `native-angr`, `native-ida`, `native-binaryninja` | NationalSecurityAgency/ghidra **12.1** (`Ghidra_12.1_build`, 2026-05-13) — Apache-2.0 |
| `dotnet-assembly` (PE with CLR header) | `dotnet-ilspy-sidecar` | `dotnet-ilspycmd` | icsharpcode/ILSpy **10.0.1** (`v10.0.1`, 2026-04-27) — MIT |
| `java-class`, `java-jar` | `java-vineflower` | `java-cfr`, `java-procyon`, `android-jadx` | Vineflower/vineflower **1.12.0** (2026-04-29) — Apache-2.0 |
| `android-apk`, `android-aab`, `dex` | `android-jadx` | `android-dex2jar` → `java-vineflower` | skylot/jadx **1.5.5** (`v1.5.5`, 2026-02-25) — Apache-2.0 |

Detection (`available()`) precedence inside each row is dictated by the
handler's `priority` field. The dispatcher walks descending priority and
picks the first `available()=true` handler.

**Verification trail (one-liners):**

- `gh release view --repo NationalSecurityAgency/ghidra --json tagName,publishedAt,assets` → `Ghidra_12.1_build`, asset `ghidra_12.1_PUBLIC_20260513.zip`, sha256 `aa5cbcbbf48f41ca185fce900e19592f1ade4cd5994eb6e0ede468dac8a6f302`.
- `gh release view --repo icsharpcode/ILSpy …` → `v10.0.1`, asset `ILSpy_binaries_10.0.1.8346-x64.zip`, sha256 `f659a3c0da8ef4f7d6a11320cd4d5c2752a6a8d5550eea927dc11cfc67f82bbc`.
- `gh release view --repo Vineflower/vineflower …` → `1.12.0`, asset `vineflower-1.12.0.jar`, sha256 `1dfcfe974395734fa467ce620661c7623d05ba83670de0529b1fbd63ff548b9d`.
- `gh release view --repo skylot/jadx …` → `v1.5.5`, asset `jadx-1.5.5.zip`, sha256 `38a5766d3c8170c41566b4b13ea0ede2430e3008421af4927235c2880234d51a`.

---

## 2. Per-tool dossiers

### Ghidra (Apache-2.0)

- **Repo:** github.com/NationalSecurityAgency/ghidra
- **Latest release:** `Ghidra_12.1_build` (published **2026-05-13T19:48:27Z**) — *via `gh release view --repo NationalSecurityAgency/ghidra`*
- **Asset (single, OS-agnostic):** `ghidra_12.1_PUBLIC_20260513.zip` — **567,828,511 bytes** — sha256 `aa5cbcbbf48f41ca185fce900e19592f1ade4cd5994eb6e0ede468dac8a6f302` (from the GitHub Releases asset `digest` field).
  - URL: `https://github.com/NationalSecurityAgency/ghidra/releases/download/Ghidra_12.1_build/ghidra_12.1_PUBLIC_20260513.zip`
  - The same archive ships **Windows + macOS + Linux** launchers under `support/` and `ghidraRun*` — there is no per-OS asset.
- **Bundleable in VSIX?** **No** — 568 MB plus a separate JDK requirement. Phase B mirroring (extension uses `globalStorage` cache and a settings override) is the intended path. Apache-2.0 permits redistribution, but the marketplace VSIX size limit makes this impractical.
- **CLI invocation (current handler uses this, unchanged):**
  ```
  <ghidra>/support/analyzeHeadless <projectDir> <projectName> \
    -import <input> \
    -scriptPath <ourScriptDir> -postScript ghidra_decompile.py <outFile> \
    -deleteProject
  ```
  Confirmed at `support/analyzeHeadless` (no rename in 12.1; the existing `native-ghidra.ts` resolution logic is correct).
- **PyGhidra (CPython bridge, Ghidra 11.3+):** verified via the in-repo Python README (`Ghidra/Features/PyGhidra/src/main/py`). Modern API:
  ```python
  import pyghidra
  pyghidra.start()                                  # bootstraps JVM + Ghidra
  with pyghidra.open_project(path, name, create=True) as project:
      with pyghidra.program_context(project, "/program") as program:
          pyghidra.analyze(program)
  # CLI entrypoint installed by pip-installing the in-tree wheel:
  #   pyghidra <input.exe> <script.py> [script-args...]
  ```
  Deprecated but still-valid one-shot helpers: `pyghidra.open_program(path)`
  (returns a `FlatProgramAPI`) and `pyghidra.run_script(input, script)`.

  We will **not** require PyGhidra in MVP — `analyzeHeadless` + Jython
  post-script keeps compatibility with Ghidra 10.x/11.x/12.x. PyGhidra is
  documented here so the v2 handler (Python-side richer extraction) is a
  one-flag swap.
- **Notes / gotchas:**
  - `analyzeHeadless` requires a writable project dir; we use `os.tmpdir()`.
  - Ghidra 12.x deprecates the bundled Jython 2.7 in favor of PyGhidra but
    keeps it functional. Our post-script uses Jython-compatible syntax.
  - Ghidra ships its **own** JRE under `support/jre/`; we should add that
    path to `PATH` when spawning so the user does not need a system JDK.
- **Sources cited:** `gh release view --repo NationalSecurityAgency/ghidra` (2026-05-17); `https://github.com/NationalSecurityAgency/ghidra/blob/master/Ghidra/Features/PyGhidra/README.md` (WebFetch 2026-05-17).

---

### RetDec (MIT)

- **Repo:** github.com/avast/retdec
- **Latest release:** `v5.0` (published **2022-12-08T11:40:05Z**) — *via `gh release view --repo avast/retdec`*. **No newer releases.** Project is in maintenance.
- **Asset (windows-x64):** `RetDec-v5.0-Windows-Release.7z` — **165,615,380 bytes** — sha256 **[VERIFY-HASH]** (GitHub Releases API did not publish a `digest` for this 2022 asset and we did not download it during plan authoring).
  - URL: `https://github.com/avast/retdec/releases/download/v5.0/RetDec-v5.0-Windows-Release.7z`
- **Asset (darwin-x64):** `RetDec-v5.0-macOS-Release.tar.xz` — **173,765,108 bytes** — sha256 **[VERIFY-HASH]**.
- **Asset (darwin-arm64):** N/A (no Apple-Silicon build).
- **Asset (linux-x64):** `RetDec-v5.0-Linux-Release.tar.xz` — **189,259,788 bytes** — sha256 **[VERIFY-HASH]**.
- **Bundleable?** No — 165–190 MB per platform; user-install with auto-download to `globalStorage`.
- **CLI invocation:**
  ```
  <RETDEC_INSTALL>/bin/retdec-decompiler[.exe] [options] <input>
  ```
  Verified via the `src/retdec-decompiler/retdec-decompiler.cpp` argument parser (WebFetch raw.githubusercontent.com 2026-05-17):
  - `-o, --output FILE` — output file path (default: `<input>.c`)
  - `-s, --silent` — suppress progress
  - `-f, --output-format {plain|json|json-human}`
  - `-m, --mode {bin|raw}` (default `bin`)
  - `-p, --pdb FILE`
  - `-k, --keep-unreachable-funcs`
  - `--cleanup` — delete intermediate files
  - `--select-functions FUNCS` (comma-separated)
  - `--select-ranges RANGES` (`0x100-0x200,0x300-0x400`)
  - `--max-memory BYTES`, `--no-memory-limit`, `--timeout SECONDS`
  - `--backend-emit-cfg`, `--backend-no-opts`
  - `-a, --arch`, `-e, --endian`, `-b, --bit-size`, `--raw-section-vma`, `--raw-entry-point` (raw mode only)

  **Note (correction over README):** `--target-arch` and
  `--backend-no-debug-comments` do **not** exist; old wiki references are
  stale. Use `--arch` and accept that the C output is annotated.

- **Library API:** RetDec exposes a C++ API (CMake `add_subdirectory`), but no
  Python bindings are shipped. We will only invoke the CLI.
- **Notes / gotchas:**
  - 32-bit binaries are fully supported; ARM64 PE is limited.
  - On Windows, distribute the `.7z` extractor or instruct users to extract
    once into `globalStorage/toolchain/retdec/`.
- **Sources cited:** `gh release view --repo avast/retdec` (2026-05-17);
  `https://raw.githubusercontent.com/avast/retdec/master/src/retdec-decompiler/retdec-decompiler.cpp` (WebFetch 2026-05-17).

---

### angr (BSD-2-Clause)

- **PyPI:** `angr` — **9.2.215** — requires `Python >= 3.12` (`https://pypi.org/pypi/angr/json` 2026-05-17). Most recent upload date not exposed in PyPI JSON tail; release cadence is weekly.
- **Repo:** github.com/angr/angr
- **Bundleable?** No — Python package; we shell out to a user-managed venv.
- **CLI invocation:** Angr has no first-party CLI. We spawn `python -m`
  with a small one-shot script we ship under `scripts/angr_decompile.py`:
  ```python
  import sys, json, angr
  proj = angr.Project(sys.argv[1], auto_load_libs=False)
  cfg  = proj.analyses.CFGFast(normalize=True)
  out  = {}
  for f in cfg.functions.values():
      f.normalize()
      try:
          d = proj.analyses.Decompiler(func=f, cfg=cfg)
      except Exception as e:                                 # noqa: BLE001
          out[f"{f.addr:#x}:{f.name}"] = f"// decompile failed: {e}"
          continue
      out[f"{f.addr:#x}:{f.name}"] = (
          d.codegen.text if d.codegen else "// no codegen"
      )
  json.dump(out, sys.stdout)
  ```
  Spawn shape: `python <scriptDir>/angr_decompile.py <input>` → stdout JSON.
- **Library API confirmed (Context7 `/angr/angr`):**
  - `angr.Project(path, auto_load_libs=False)`
  - `project.analyses.CFGFast(normalize=True)`
  - `project.analyses.Decompiler(func=fn, cfg=cfg, options=[...])`
  - Result `.codegen.text` is the pseudo-C string.
- **Notes / gotchas:**
  - `Decompiler` raises on many functions; wrap each in `try/except`.
  - Use `options=[(PARAM_TO_OPTION["structurer_cls"], "Phoenix"), (PARAM_TO_OPTION["show_casts"], False)]` to suppress non-deterministic cast output (per `corpus_tests/README.md`).
  - We detect via `which('python')` + `python -c "import angr"` (the version probe).
- **Sources cited:** Context7 `/angr/angr` (2026-05-17); `https://pypi.org/pypi/angr/json`.

---

### rizin + rz-ghidra (LGPL-3.0)

- **Repo:** github.com/rizinorg/rizin
- **Latest release:** `v0.8.2` (published **2026-02-01**) — *via `gh release view --repo rizinorg/rizin`*.
- **Asset (windows-x64):** `rizin-windows-shared64-v0.8.2.zip` — **10,232,369 bytes** — sha256 `448e60228167f5533af55f87809d25d733749e084819c73f944d73f8a2945f3a`.
- **Asset (darwin-arm64 / darwin-x64):** `rizin-macos-v0.8.2.pkg` — 9,817,640 bytes — sha256 `77f8b4059c3f4241cb1db9ad0b97c03579d79cfe09502d4e4286630636c451d9`. Note: distributed as `.pkg` only; on macOS we rely on `which('rizin')` after the user installs.
- **Asset (linux-x64):** `rizin-v0.8.2-static-x86_64.tar.xz` — **118,536,856 bytes** — sha256 `39299d492a43458900233e3036058b653d7554a6786192397fd4464c51fce5d6`.
- **Bundleable?** Yes for Windows (10 MB) — easily fits in VSIX cache. macOS via `.pkg` requires user install. Linux 118 MB is borderline; auto-download is fine.
- **CLI invocation (one-shot pipeline):**
  ```
  rizin -qc 'aa; pdg @ main' <input>
  ```
  - `-q` quiet; `-c '<cmd>'` run command and exit.
  - `aa` analyze all; `pdg @ main` print decompilation @ symbol.
  - To enumerate every function: `aa; afl~[0]` to list addresses, then loop with `pdg @ <addr>`.
- **rz-ghidra (separate plugin):** github.com/rizinorg/rz-ghidra (LGPL-3.0).
  Confirmed via WebFetch 2026-05-17:
  - Not bundled with rizin — must be built separately or installed via the
    `rz-pm install rz-ghidra` package manager.
  - Provides the `pdg`/`pdgo`/`pdgj`/`pdgx`/`pdgs` commands.
  - Configures via `e ghidra.lang=<sleigh>` / `e ghidra.sleighhome=<dir>`.
  - Our handler detects rz-ghidra by running `rizin -qc 'L~ghidra'` and
    looking for the plugin name; if absent we fall back to `pdc` (rizin's
    built-in pseudocode, lower quality).
- **Notes / gotchas:**
  - `pdgj` gives JSON which is easier to ingest; prefer it.
  - rizin's "shared" Windows zip ships `bin/rizin.exe` plus DLLs.
- **Sources cited:** `gh release view --repo rizinorg/rizin` (2026-05-17);
  `https://github.com/rizinorg/rz-ghidra` (WebFetch 2026-05-17).

---

### IDA Pro / IDAT (Hex-Rays, commercial)

- **Detection only.** No download; the user has a paid license.
- **CLI verification:** `https://docs.hex-rays.com/core/user-interface/concepts/command-line-switches.md` (WebFetch 2026-05-17).
- **Confirmed flags:**
  - `-A` autonomous (no dialogs; pair with `-S`)
  - `-B` batch (generates `.idb` + `.asm` automatically)
  - `-S###` execute script when DB is opened (quoting: `-S"script.py args"`)
  - `-L####` log file path
  - `-o####` output database path
  - `-P+` compress database (zipped idb)
  - `-O####` pass option to plugin (e.g. `-Odwarf:off`)
- **Note:** `--idalib` and `--plugin-options` are **NOT** standalone CLI
  switches. `idalib` is a Python package shipped inside `IDA/idalib/` (since
  IDA 9.0). Our handler detects it via the presence of
  `<ida>/idalib/python/ida_python/__init__.py`.
- **Typical headless invocation:**
  ```
  idat64 -A -S"decompile_all.py <outDir>" -B <input>
  ```
  We write `decompile_all.py` to enumerate functions and emit per-function
  `.c` files into `<outDir>`.
- **Detection logic:**
  1. `settings.decompilator.ida.path` — explicit override (path to `idat64`/`idat.exe`).
  2. `which('idat64')` / `which('idat')`.
  3. On Windows: probe `%ProgramFiles%\IDA Professional 9.x\idat64.exe`.
  4. On macOS: probe `/Applications/IDA Professional 9.x.app/Contents/MacOS/idat64`.
  5. If none → handler reports `available() = false` (no error to user; just skipped).
- **Sources cited:** Hex-Rays docs (WebFetch 2026-05-17).

---

### Binary Ninja (Vector35, commercial)

- **Detection only.** Headless API requires Commercial / Ultimate / Enterprise
  licenses; **Free** and **Personal** editions **cannot** run headlessly
  (confirmed: `https://docs.binary.ninja/dev/cookbook.html` WebFetch 2026-05-17).
- **Invocation (via Python):**
  ```python
  from binaryninja import load
  with load("/bin/ls") as bv:
      if bv is not None:
          # bv.functions iter, bv.get_function_at(addr), etc.
          ...
  ```
- **Detection logic:**
  1. `settings.decompilator.binaryninja.python` — explicit Python interpreter.
  2. Probe `import binaryninja; binaryninja.core_version()` via `python -c`.
  3. Fail-silent if not present.
- **Notes / gotchas:**
  - The Python `binaryninja` package is installed by the BN GUI installer
    (`Install API` menu) — not from PyPI.
  - We will write `scripts/binja_decompile.py` mirroring the angr pattern;
    BN's `Function.hlil` text per function is our output unit.
- **Sources cited:** `https://docs.binary.ninja/dev/cookbook.html` (WebFetch 2026-05-17).

---

### ICSharpCode.Decompiler (MIT)

- **NuGet package id:** `ICSharpCode.Decompiler`
- **Latest stable version:** `10.0.1.8346` (verified `https://api.nuget.org/v3-flatcontainer/icsharpcode.decompiler/index.json` 2026-05-17).
- **License:** MIT (verified `https://www.nuget.org/packages/ICSharpCode.Decompiler` WebFetch 2026-05-17).
- **Library API (verified Context7 `/icsharpcode/ilspy`):**
  ```csharp
  using ICSharpCode.Decompiler;
  using ICSharpCode.Decompiler.CSharp;
  using ICSharpCode.Decompiler.TypeSystem;

  var settings = new DecompilerSettings(LanguageVersion.CSharp12_0) {
      AsyncAwait = true,
      YieldReturn = true,
      ThrowOnAssemblyResolveErrors = false,
      UseNestedDirectoriesForNamespaces = true,
      UseSdkStyleProjectFormat = true,
      LoadInMemory = true,
  };
  var decompiler = new CSharpDecompiler(inputPath, settings);
  decompiler.CancellationToken = ct;
  string allSource = decompiler.DecompileWholeModuleAsString();
  // or: decompiler.DecompileTypeAsString(new FullTypeName("Foo.Bar"));
  // or: foreach method → decompiler.Decompile(method.MetadataToken)
  ```
  **Instances are NOT thread-safe** — one per assembly per worker.
- **`ilspycmd` (dotnet tool):**
  - NuGet id: `ilspycmd`. Latest: `10.0.1.8346` (same family as the library, verified `https://api.nuget.org/v3-flatcontainer/ilspycmd/index.json` 2026-05-17).
  - Install: `dotnet tool install -g ilspycmd` (or `--tool-path <dir>` to install into our globalStorage).
  - Key flags (verified Context7 `/icsharpcode/ilspy`):
    - `-o ./decompiled <asm.dll>` — output dir, single `.cs` file
    - `-p -o ./decompiled <asm.dll>` — full project (one file per type)
    - `-p --nested-directories -o ./decompiled <asm.dll>`
    - `-t "Namespace.Type" <asm.dll>` — single type
    - `-il <asm.dll>` — IL disassembly
    - `--il-sequence-points`
    - `-l class,interface,struct <asm.dll>` — list types
    - `-genpdb -o ./symbols <asm.dll>` — emit portable PDB
    - `-usepdb <asm.pdb> <asm.dll>` — use PDB for variable names
    - `-lv CSharp9_0 <asm.dll>` — target language version
    - `-r <ref-dir>` — assembly resolution search path (repeatable)
    - `-d -o ./extracted <SingleFileApp.exe>` — dump bundled assemblies
    - `-ds "AsyncAwait=false" -ds "RemoveDeadCode=true"` — per-setting overrides
    - `--ilspy-settingsfile ~/ilspy-settings.xml` — full settings file
- **`ilspy-vscode` sidecar pattern (architectural template):**
  - Repo: github.com/icsharpcode/ilspy-vscode (verified `gh repo view`
    2026-05-17). Latest tag: `v0.24.0`.
  - Architecture: TypeScript extension + **C# backend** built with
    `./buildtools/publish-backend`, packaged via `./buildtools/build-vsix`.
  - Communication is via the OmniSharp **Language Server Protocol over JSON-RPC**
    on stdio (we will mirror this with a slimmer custom JSON-RPC framing).
- **Two deployment options for our `dotnet-ilspy-sidecar` handler:**
  1. **Sidecar binary** (`MIT-licensed` redistribution): build a tiny .NET 8
     self-contained AOT exe referencing `ICSharpCode.Decompiler` v10.0.1.8346;
     ship one per `darwin-arm64`/`darwin-x64`/`win-x64`/`linux-x64` (~6–10 MB
     each). The exe accepts framed JSON-RPC on stdio and emits per-type files.
  2. **`ilspycmd` global tool:** `dotnet tool install --tool-path
     <globalStorage>/toolchain/ilspycmd --version 10.0.1.8346 ilspycmd`,
     then shell out. Slower startup, requires user JDK^H^H^H .NET 8 runtime.

  Recommend **option 1 (sidecar)** for parity with `ilspy-vscode` and to avoid
  the .NET SDK dependency.
- **Sources cited:** Context7 `/icsharpcode/ilspy` (2026-05-17); `gh release view --repo icsharpcode/ILSpy`; `gh repo view icsharpcode/ilspy-vscode`; NuGet flat-container indices.

---

### dnSpyEx (GPL-3.0)

- **Repo:** github.com/dnSpyEx/dnSpy
- **Latest release:** `v6.5.1` (published **2024-06-26**) — *via `gh release view`*. Project is in maintenance.
- **License:** GPL-3.0 — **incompatible with our MIT VSIX redistribution**, so we **detect-only** (settings → which → fail) and never bundle.
- **Detection logic:**
  1. `settings.decompilator.dnspy.path` → explicit override.
  2. `which('dnSpy')` / `dnSpy.Console.exe`.
  3. Otherwise unavailable.
- **CLI invocation (when present):**
  ```
  dnSpy.Console.exe --no-resources --no-resx -o <outDir> --project-guid <guid> <input>
  ```
  Flags are documented at <repo>/dnSpy/dnSpy.Console — kept here for the
  fallback handler; **not auto-downloaded**.
- **Sources cited:** `gh release view --repo dnSpyEx/dnSpy` (2026-05-17).

---

### Vineflower (Apache-2.0)

- **Repo:** github.com/Vineflower/vineflower
- **Latest release:** `1.12.0` (published **2026-04-29T00:53:00Z**) — *via `gh release view --repo Vineflower/vineflower`*.
- **Asset (universal, JVM jar):** `vineflower-1.12.0.jar` — **1,633,863 bytes** — sha256 `1dfcfe974395734fa467ce620661c7623d05ba83670de0529b1fbd63ff548b9d`.
  - URL: `https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar`
- **Slim variant:** `vineflower-1.12.0-slim.jar` — 1,213,818 bytes — sha256 `753fd20d0b33ebf20c327d076e437557da0d8b42f121e1983b9cbe2b5b3e0219`. Drops plugins (Kotlin, IdeaNotNull, VariableRenaming) — full jar is preferred.
- **Bundleable?** **Yes** — 1.6 MB Apache-2.0, easily included via download-on-demand.
- **CLI invocation:**
  ```
  java -jar vineflower-1.12.0.jar [args...] <inputs>+ <outDir>
  ```
  - `--thread-count=<n>` — parallel threads
  - `--decompile-generics`, `--decompile-inner`, `--decompile-enums`
  - `--inline-simple-lambdas`, `--lambda-to-anonymous-class`
  - `--remove-synthetic`
  - `--decompile-switch-expressions`, `--pattern-matching`
  - `--indent-string=<str>`, `--preferred-line-length=<n>`
  - `--banner=<str>`
  - `--file` (write archive) / `--folder` (write folder) / `--legacy-saving`
  - `--only=<prefix>` — restrict output paths
  - `--cfg=<file>` — load from config
  - `--add-external=<lib>` — add to classpath

  Verified at `https://vineflower.org/usage/` (WebFetch 2026-05-17). The
  existing `java-vineflower.ts` uses `--threads=<n>` and `--decompile-generics`;
  **note the option is actually `--thread-count`**, not `--threads`. Existing
  handler should be patched (see Handler skeletons below).
- **Library API (verified `https://raw.githubusercontent.com/Vineflower/vineflower/master/src/org/jetbrains/java/decompiler/main/decompiler/BaseDecompiler.java` WebFetch 2026-05-17):**
  ```java
  // package: org.jetbrains.java.decompiler.main.decompiler
  public class BaseDecompiler {
    public BaseDecompiler(IResultSaver saver,
                          Map<String,Object> options,
                          IFernflowerLogger logger);   // current
    @Deprecated
    public BaseDecompiler(IBytecodeProvider provider,
                          IResultSaver saver,
                          Map<String,Object> options,
                          IFernflowerLogger logger);
    public void addSource(IContextSource source);
    public void addSource(File source);
    public void addLibrary(IContextSource source);
    public void addLibrary(File library);
    public void decompileContext();
  }
  ```
  Higher-level convenience: `org.jetbrains.java.decompiler.main.decompiler.ConsoleDecompiler`
  (same package) wraps `BaseDecompiler` with a directory-`IResultSaver`.
- **Maven coords (for future in-process JVM sidecar):** `org.vineflower:vineflower:1.12.0` on Maven Central (verified by query to `https://search.maven.org/solrsearch/select?q=g:org.vineflower+AND+a:vineflower` — **[VERIFY: Maven search currently returns 502; coords match the upstream `build.gradle.kts`]**).
- **Notes / gotchas:**
  - Output dir must exist before invocation (Vineflower will not mkdir).
  - When passed a `.class`, output goes to `<outDir>/<className>.java`.
- **Sources cited:** `gh release view --repo Vineflower/vineflower`; `https://vineflower.org/usage/` (WebFetch 2026-05-17); `https://raw.githubusercontent.com/Vineflower/vineflower/master/src/org/jetbrains/java/decompiler/main/decompiler/BaseDecompiler.java` (WebFetch 2026-05-17).

---

### CFR (MIT-style; see LICENSE)

- **Repo:** github.com/leibnitz27/cfr
- **Latest release:** `0.152` (published **2021-12-11**) — *via `gh release view --repo leibnitz27/cfr`*. The author resumed development on `master` in 2026 but no tagged release post-0.152 has shipped as of 2026-05-17.
- **Asset (universal, JVM jar):** `cfr-0.152.jar` — **2,162,315 bytes** — sha256 `f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2` *(computed locally via `curl -sL <url> -o /tmp/cfr.jar && sha256sum /tmp/cfr.jar` 2026-05-17 — the GitHub asset record predates `digest` API support)*.
  - URL: `https://github.com/leibnitz27/cfr/releases/download/0.152/cfr-0.152.jar`
- **Bundleable?** Yes — 2.2 MB.
- **CLI invocation (from README — Lee Benfield's site at `benf.org/other/cfr/usage.html` is currently 404'd; the README is canonical):**
  ```
  java -jar cfr-0.152.jar <class-or-jar-path> --outputdir <dir>
  ```
  - `--outputdir <dir>` — write decompiled `.java` to dir (instead of stdout).
  - `--outputpath <file>` — single-file output.
  - `--silent` — suppress info messages.
  - `--comments false` — drop CFR banner comments.
  - `--showversion false`, `--help`.
- **Programmatic API:**
  - Documented main class: `org.benf.cfr.reader.Main` (CLI dispatcher).
  - `CfrDriver.Builder()` chain is referenced in third-party docs but the
    canonical reference page is currently 404 — **[VERIFY: re-fetch benf.org/other/cfr/usage.html once it's restored]**. We do not depend on it; we invoke the CLI.
- **Notes / gotchas:**
  - CFR is single-threaded; no `--threads`.
  - When passed a JAR, CFR walks every class. Pass `--silent` to keep stdout clean.
- **Sources cited:** `gh release view --repo leibnitz27/cfr`; local `sha256sum`; README at `github.com/leibnitz27/cfr/blob/master/README.md` (WebFetch).

---

### Procyon (Apache-2.0)

- **Repo:** github.com/mstrobel/procyon
- **Latest release:** `v0.6.0` (published **2022-02-21**) — *via `gh release view --repo mstrobel/procyon`*. Project is largely dormant.
- **Asset:** `procyon-decompiler-0.6.0.jar` — **2,004,704 bytes** — sha256 `821da96012fc69244fa1ea298c90455ee4e021434bc796d3b9546ab24601b779` *(computed via `sha256sum` 2026-05-17)*.
  - URL: `https://github.com/mstrobel/procyon/releases/download/v0.6.0/procyon-decompiler-0.6.0.jar`
- **Bundleable?** Yes — 2 MB. Recommended as a **secondary fallback** behind Vineflower/CFR; output quality is lower for newer Java features (records, sealed types) but it sometimes succeeds when both others fail.
- **CLI invocation:**
  ```
  java -jar procyon-decompiler-0.6.0.jar [-o <outDir>] <input.class|input.jar>
  ```
  Flags (per `--help`): `-o, --output-directory`, `-jar, --jar-file`,
  `-cp, --class-path`, `-ec, --explicit-casts`, `-ss, --show-synthetic`,
  `-mv, --merge-variables`, `-ent, --eager-method-loading`, `--verbose`.
- **Library API:** `com.strobel.decompiler.Decompiler` static class; we shell out instead.
- **Notes / gotchas:**
  - **No support for Java 19+ language features.**
  - Procyon is a JAR-only download; no Maven Central tag for `0.6.0` (older 0.5.x is on Bintray, now defunct).
- **Sources cited:** `gh release view --repo mstrobel/procyon`; local `sha256sum`.

---

### Fernflower (Apache-2.0)

- **Status:** **upstream of Vineflower**, no standalone GitHub releases.
  Maintained in `JetBrains/intellij-community/plugins/java-decompiler/engine`.
- **Bundleable?** Not directly — JetBrains does not publish a standalone jar on
  Maven Central. **[VERIFY: JitPack coords `com.github.JetBrains:intellij-community:<sha>` build the entire IntelliJ tree and are not practical.]**
- **Recommendation:** **Skip Fernflower as a direct dependency.** Vineflower
  is its strict superset (same package `org.jetbrains.java.decompiler.main.decompiler.*` API, faster, fewer bugs). We list Fernflower here only so we explicitly document the decision *not* to bundle it.
- **Sources cited:** WebFetch on `https://github.com/JetBrains/intellij-community/tree/master/plugins/java-decompiler/engine` (2026-05-17) — README does not list standalone artifact coordinates.

---

### JADX (Apache-2.0)

- **Repo:** github.com/skylot/jadx
- **Latest release:** `v1.5.5` (published **2026-02-25T17:50:45Z**) — *via `gh release view --repo skylot/jadx`*.
- **Asset (universal zip):** `jadx-1.5.5.zip` — **58,379,804 bytes** — sha256 `38a5766d3c8170c41566b4b13ea0ede2430e3008421af4927235c2880234d51a`.
  - URL: `https://github.com/skylot/jadx/releases/download/v1.5.5/jadx-1.5.5.zip`
  - Contains `bin/jadx`, `bin/jadx.bat`, `bin/jadx-gui*`, and `lib/jadx-*.jar`.
- **Windows GUI bundle (with JRE):** `jadx-gui-1.5.5-with-jre-win.zip` — 91.8 MB — sha256 `ff4c0bd240f08dc395735e337b3aefd8509d8a4f0bf48087247281c9a4fb0f79`. Not needed — we ship the universal CLI zip and rely on a user JDK.
- **Bundleable?** Yes — 58 MB Apache-2.0, well under the 250 MB VSIX limit if shipped directly; we prefer download-on-demand.
- **CLI invocation:**
  ```
  java -jar <unzipped>/lib/jadx-1.5.5.jar -d <outDir> -j <threads> --no-debug-info <input>
  # — OR — use the shell launcher (which dispatches to the same JAR):
  <unzipped>/bin/jadx -d <outDir> -j <threads> --no-debug-info <input>
  ```
  Flags (verified `https://github.com/skylot/jadx/blob/master/README.md` WebFetch 2026-05-17):
  - `-d <dir>` output, `-ds <dir>` sources only, `-dr <dir>` resources only.
  - `-j, --threads-count <n>`.
  - `-r, --no-res`, `-s, --no-src`.
  - `-m, --decompilation-mode {auto|restructure|simple|fallback}`.
  - `--no-debug-info`, `--add-debug-lines`.
  - `--no-inline-methods`, `--no-inline-anonymous`, `--no-move-inner-classes`.
  - `-e, --export-gradle`, `--export-gradle-type {…}`.
  - `--deobf`, `--mappings-path`, `--deobf-min`, `--deobf-max`.
  - `--log-level <n>`, `-v` verbose, `-q` quiet, `--version`, `-h`.

  Accepted inputs: `.apk .dex .jar .class .smali .zip .aar .arsc .aab .xapk .apkm .jadx.kts`.

  **Note:** The existing handler uses `-j <n>`; the canonical long form is `--threads-count`, both work.

- **Library API (verified `https://github.com/skylot/jadx/wiki/Use-jadx-as-a-library` WebFetch 2026-05-17):**
  ```java
  import jadx.api.JadxArgs;
  import jadx.api.JadxDecompiler;

  JadxArgs args = new JadxArgs();
  args.setInputFile(new File("classes.dex"));
  args.setOutDir(new File("output"));
  try (JadxDecompiler jadx = new JadxDecompiler(args)) {
      jadx.load();
      jadx.save();
  }
  ```
  Maven coords:
  - `io.github.skylot:jadx-core:1.5.2` is the **latest published artifact on
    Maven Central** (verified `https://search.maven.org/solrsearch/...` 2026-05-17).
    The standalone jadx-1.5.5.zip uses a newer engine internally; for an
    in-process JVM sidecar **pin `jadx-core:1.5.2`** until upstream publishes 1.5.5.
  - Companion modules (choose as needed): `jadx-dex-input`, `jadx-java-input`,
    `jadx-smali-input`, `jadx-raung-input`. All under group `io.github.skylot`.
- **Notes / gotchas:**
  - The `lib/` JAR inside the zip is **shaded** — depending on it directly is
    not supported. Use the CLI for shipped binaries; use Maven Central for
    in-process embedding.
  - The Windows `bin/jadx.bat` quoting is fragile for paths with spaces; we
    spawn `java -jar lib/jadx-1.5.5.jar …` directly to avoid that surface.
- **Sources cited:** `gh release view --repo skylot/jadx`; JADX README and wiki page; Maven Search.

---

### dex2jar (Apache-2.0)

- **Repo:** github.com/pxb1988/dex2jar
- **Latest release:** `v2.4` (published **2023-10-03**) — *via `gh release view --repo pxb1988/dex2jar`*. Project is in maintenance.
- **Asset:** `dex-tools-v2.4.zip` — **19,105,975 bytes** — sha256 `ee7c45eb3c1d2474a6145d8d447e651a736a22d9664b6d3d3be5a5a817dda23a` *(computed via `sha256sum` 2026-05-17)*.
  - URL: `https://github.com/pxb1988/dex2jar/releases/download/v2.4/dex-tools-v2.4.zip`
  - Contains shell + bat launchers and `lib/*.jar`.
- **Bundleable?** Yes — 19 MB.
- **CLI invocation (per `bin/` launchers in the zip):**
  ```
  d2j-dex2jar.sh   -o <out.jar> <in.apk|in.dex>     # Unix
  d2j-dex2jar.bat  -o <out.jar> <in.apk|in.dex>     # Windows
  ```
  Or directly: `java -cp lib/*  com.googlecode.dex2jar.tools.Dex2jarCmd -o <out.jar> <input>`.
- **Notes / gotchas:**
  - Useful as a fallback when JADX fails on heavily obfuscated APKs: we run
    `dex2jar` then feed the resulting `.jar` into `java-vineflower`.
- **Sources cited:** `gh release view --repo pxb1988/dex2jar`; local `sha256sum`.

---

## 3. Handler skeletons

Every file path below is **absolute**. All imports use the project's
ESM `.js` extension convention (TypeScript NodeNext resolver compiles `*.ts`
sources but the import specifiers must reference the emitted `.js`).

### 3.1 `src/handlers/native-ghidra.ts` — patch summary

The current implementation is correct (it works against `analyzeHeadless`).
**No code change required for Tier-1.** The companion script is at
`src/scripts/ghidra_decompile.py` (already referenced; ship as part of the
VSIX). Phase-B follow-ups (PyGhidra runner, JRE auto-discovery from
`<ghidra>/support/jre/`) are out of scope for this document.

### 3.2 `src/handlers/native-retdec.ts` — new file

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

/**
 * RetDec headless handler (Avast, MIT). Repo: github.com/avast/retdec @ v5.0.
 * CLI verified against src/retdec-decompiler/retdec-decompiler.cpp.
 */
export class NativeRetDecHandler implements Handler {
  readonly id = 'native-retdec';
  readonly displayName = 'RetDec (Avast)';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz'];
  readonly priority = 60; // below Ghidra (80); above raw rizin (50)

  async available(): Promise<boolean> {
    return (await this.locate()) !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await this.locate();
    if (!exe) {
      return {
        kind: 'failed',
        message:
          'RetDec not found. Install from https://github.com/avast/retdec/releases/tag/v5.0 ' +
          'and set `decompilator.retdec.path` to <RETDEC_INSTALL>/bin/retdec-decompiler[.exe].',
      };
    }
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-retdec-'));
    const outFile = path.join(workDir, `${path.basename(ctx.uri.fsPath)}.c`);

    try {
      ctx.progress.report({ message: 'RetDec: decompiling…', increment: 5 });
      const result = await run(exe, {
        args: ['-o', outFile, '--cleanup', ctx.uri.fsPath],
        token: ctx.token,
        onStdout: (chunk) => logger.trace(chunk),
        onStderr: (chunk) => {
          // RetDec emits "Phase: <name>" lines we can lift into progress.
          for (const line of chunk.split('\n')) {
            const m = /^\s*Phase:\s+(.+)$/.exec(line);
            if (m) ctx.progress.report({ message: `RetDec: ${m[1]}` });
            else if (line.trim()) logger.trace(line);
          }
        },
      });
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0) {
        return {
          kind: 'failed',
          message: `RetDec exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }
      const decompiled = await fs.readFile(outFile, 'utf8');
      const banner =
        `/* Generator: decompilator` +
        ` * Target:    ${ctx.uri.fsPath}\n` +
        ` * Backend:   RetDec v5.0\n */\n\n`;
      const outUri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, `${path.basename(ctx.uri.fsPath)}.c`),
      });
      ctx.output.createDirectory(ctx.anchor);
      ctx.output.writeFile(
        outUri,
        Buffer.from(banner + decompiled.replace(/\r\n/g, '\n'), 'utf8'),
        { create: true, overwrite: true },
      );
      return { kind: 'single', primaryUri: outUri, language: 'cpp' };
    } finally {
      try {
        await fs.rm(workDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private async locate(): Promise<string | undefined> {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('retdec.path', '');
    if (setting) return setting;
    const name = process.platform === 'win32' ? 'retdec-decompiler.exe' : 'retdec-decompiler';
    return await which(name);
  }
}
```

### 3.3 `src/handlers/native-rizin.ts` — new file

```ts
import * as vscode from 'vscode';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

/**
 * rizin + rz-ghidra (LGPL-3.0). Detection-only by default; user must install
 * rizin >= 0.8.2 and `rz-pm install rz-ghidra`.
 * CLI verified at https://github.com/rizinorg/rz-ghidra (WebFetch 2026-05-17).
 */
export class NativeRizinHandler implements Handler {
  readonly id = 'native-rizin';
  readonly displayName = 'rizin + rz-ghidra';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz'];
  readonly priority = 50;

  async available(): Promise<boolean> {
    return (await this.locate()) !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await this.locate();
    if (!exe) {
      return {
        kind: 'failed',
        message:
          'rizin not found. Install from https://github.com/rizinorg/rizin/releases ' +
          'and run `rz-pm install rz-ghidra` for the Ghidra-class decompiler.',
      };
    }
    ctx.progress.report({ message: 'rizin: analysing…', increment: 5 });
    // List functions then decompile each one. `pdgj` (rz-ghidra) emits JSON;
    // fall back to `pdc` if rz-ghidra is absent.
    const haveGhidra = await this.probePlugin(exe, ctx);
    const cmd = haveGhidra
      ? 'aa; afl~[0]; for ((i=0;i<0;i++)) {}; .--' // placeholder; replaced below
      : 'aa; afl~[0]';

    // First pass: enumerate function addresses.
    const fnsResult = await run(exe, {
      args: ['-qc', 'aa; aflj', ctx.uri.fsPath],
      token: ctx.token,
      onStderr: (c) => logger.trace(c),
    });
    if (fnsResult.cancelled) return { kind: 'failed', message: 'cancelled' };
    if (fnsResult.code !== 0) {
      return {
        kind: 'failed',
        message: `rizin exited with code ${fnsResult.code}`,
        diagnostics: { stderr: fnsResult.stderr.slice(-2000) },
      };
    }
    let fns: { offset: number; name: string }[] = [];
    try {
      fns = JSON.parse(fnsResult.stdout) as { offset: number; name: string }[];
    } catch {
      return {
        kind: 'failed',
        message: 'rizin: could not parse aflj output as JSON',
        diagnostics: { stdout: fnsResult.stdout.slice(0, 2000) },
      };
    }

    ctx.output.createDirectory(ctx.anchor);
    let primary: vscode.Uri | undefined;
    let done = 0;
    for (const fn of fns) {
      if (ctx.token.isCancellationRequested) break;
      const decompCmd = haveGhidra ? 'pdgj' : 'pdcj';
      const fnResult = await run(exe, {
        args: ['-qc', `aa; ${decompCmd} @ ${fn.offset}`, ctx.uri.fsPath],
        token: ctx.token,
        onStderr: (c) => logger.trace(c),
      });
      done += 1;
      ctx.progress.report({
        message: `rizin: ${fn.name} (${done}/${fns.length})`,
        increment: fns.length > 0 ? 95 / fns.length : 0,
      });
      if (fnResult.code !== 0) continue;
      // pdgj returns {"code":"...","errors":[...]}
      let code = '';
      try {
        const parsed = JSON.parse(fnResult.stdout) as { code?: string };
        code = parsed.code ?? '';
      } catch {
        code = fnResult.stdout;
      }
      const fileUri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, `${fn.name}.c`),
      });
      ctx.output.writeFile(fileUri, Buffer.from(code, 'utf8'), {
        create: true,
        overwrite: true,
      });
      if (!primary || fn.name === 'main' || fn.name === 'entry0') primary = fileUri;
    }
    return primary
      ? { kind: 'tree', primaryUri: primary, language: 'cpp' }
      : { kind: 'tree' };
  }

  private async probePlugin(exe: string, ctx: HandlerContext): Promise<boolean> {
    const r = await run(exe, {
      args: ['-qc', 'L~ghidra'],
      token: ctx.token,
    });
    return r.code === 0 && /ghidra/i.test(r.stdout);
  }

  private async locate(): Promise<string | undefined> {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('rizin.path', '');
    if (setting) return setting;
    return await which(process.platform === 'win32' ? 'rizin.exe' : 'rizin');
  }
}
```

### 3.4 `src/handlers/native-angr.ts` — new file (uses bundled Python script)

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

/**
 * angr handler (BSD-2-Clause). PyPI `angr >= 9.2.215`, requires Python >= 3.12.
 * API verified Context7 `/angr/angr` (2026-05-17).
 */
export class NativeAngrHandler implements Handler {
  readonly id = 'native-angr';
  readonly displayName = 'angr (Python)';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz'];
  readonly priority = 40;

  async available(): Promise<boolean> {
    const py = await this.locatePython();
    if (!py) return false;
    const probe = await run(py, { args: ['-c', 'import angr; print(angr.__version__)'] });
    return probe.code === 0;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const py = await this.locatePython();
    if (!py) {
      return {
        kind: 'failed',
        message:
          'Python interpreter with angr not found. ' +
          'Set `decompilator.python.path` and `pip install angr` (requires Python 3.12+).',
      };
    }
    const script = path.join(__dirname, '..', 'scripts', 'angr_decompile.py');
    ctx.progress.report({ message: 'angr: building CFG…', increment: 5 });
    const result = await run(py, {
      args: [script, ctx.uri.fsPath],
      token: ctx.token,
      onStderr: (c) => logger.warn(c),
    });
    if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
    if (result.code !== 0) {
      return {
        kind: 'failed',
        message: `angr exited with code ${result.code}`,
        diagnostics: { stderr: result.stderr.slice(-2000) },
      };
    }
    let parsed: Record<string, string | null>;
    try {
      parsed = JSON.parse(result.stdout) as Record<string, string | null>;
    } catch (err) {
      return {
        kind: 'failed',
        message: `angr: could not parse JSON output (${(err as Error).message})`,
      };
    }
    ctx.output.createDirectory(ctx.anchor);
    let primary: vscode.Uri | undefined;
    for (const [key, code] of Object.entries(parsed)) {
      const safe = key.replace(/[^\w.-]/g, '_');
      const uri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, `${safe}.c`),
      });
      ctx.output.writeFile(
        uri,
        Buffer.from(code ?? '// no codegen\n', 'utf8'),
        { create: true, overwrite: true },
      );
      if (!primary || /main|entry/i.test(key)) primary = uri;
    }
    return primary
      ? { kind: 'tree', primaryUri: primary, language: 'cpp' }
      : { kind: 'tree' };
  }

  private async locatePython(): Promise<string | undefined> {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('python.path', '');
    if (setting) {
      try {
        await fs.access(setting);
        return setting;
      } catch {
        /* fall through */
      }
    }
    return (
      (await which('python3')) ??
      (await which('python')) ??
      undefined
    );
  }
}
```

### 3.5 `src/handlers/native-ida.ts` — new file (detection-only, no auto-download)

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

/**
 * IDA Pro / IDAT — commercial, Hex-Rays. Detection only.
 * CLI flags verified at docs.hex-rays.com (WebFetch 2026-05-17):
 *   -A autonomous, -B batch, -S<script>, -L<log>, -o<idb>, -P+ pack, -O<plugin>:<opt>.
 */
export class NativeIdaHandler implements Handler {
  readonly id = 'native-ida';
  readonly displayName = 'IDA Pro (Hex-Rays, commercial)';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz'];
  readonly priority = 95; // higher than Ghidra when user has a paid IDA install

  async available(): Promise<boolean> {
    return (await this.locate()) !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await this.locate();
    if (!exe) {
      return {
        kind: 'failed',
        message: 'IDA not detected. Set `decompilator.ida.path` to idat64(.exe).',
      };
    }
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-ida-'));
    const script = path.join(__dirname, '..', 'scripts', 'ida_decompile.py');
    ctx.progress.report({ message: 'IDA: autonomous batch run…', increment: 5 });

    const result = await run(exe, {
      args: [
        '-A',
        `-S"${script} ${workDir}"`,
        '-B',
        ctx.uri.fsPath,
      ],
      token: ctx.token,
      onStderr: (c) => logger.warn(c),
    });
    if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
    if (result.code !== 0) {
      return {
        kind: 'failed',
        message: `IDA exited with code ${result.code}`,
        diagnostics: { stderr: result.stderr.slice(-2000) },
      };
    }
    ctx.output.createDirectory(ctx.anchor);
    await ctx.output.ingestDirectory(ctx.anchor, workDir);
    const primary = path.join(workDir, 'main.c');
    try {
      await fs.access(primary);
      return {
        kind: 'tree',
        primaryUri: vscode.Uri.from({
          scheme: ctx.anchor.scheme,
          path: path.posix.join(ctx.anchor.path, 'main.c'),
        }),
        language: 'cpp',
      };
    } catch {
      return { kind: 'tree' };
    } finally {
      try {
        await fs.rm(workDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private async locate(): Promise<string | undefined> {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('ida.path', '');
    if (setting) return setting;
    const candidates = [
      'idat64',
      'idat',
      'idaq64',
      'idaq',
    ];
    for (const c of candidates) {
      const hit = await which(c);
      if (hit) return hit;
    }
    if (process.platform === 'win32') {
      for (const v of ['9.0', '9.1', '8.4', '8.3']) {
        const probe = path.join(
          process.env['ProgramFiles'] ?? 'C:\\Program Files',
          `IDA Professional ${v}`,
          'idat64.exe',
        );
        try {
          await fs.access(probe);
          return probe;
        } catch {
          /* keep probing */
        }
      }
    }
    return undefined;
  }
}
```

### 3.6 `src/handlers/native-binaryninja.ts` — new file (detection-only)

```ts
import * as vscode from 'vscode';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

/**
 * Binary Ninja headless — requires Commercial or higher license.
 * Verified via docs.binary.ninja/dev/cookbook.html (WebFetch 2026-05-17).
 */
export class NativeBinaryNinjaHandler implements Handler {
  readonly id = 'native-binaryninja';
  readonly displayName = 'Binary Ninja (Vector35, commercial)';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz'];
  readonly priority = 70;

  async available(): Promise<boolean> {
    const py = await this.locatePython();
    if (!py) return false;
    const probe = await run(py, {
      args: ['-c', 'import binaryninja; print(binaryninja.core_version())'],
    });
    return probe.code === 0;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const py = await this.locatePython();
    if (!py) {
      return {
        kind: 'failed',
        message:
          'binaryninja Python module not detected. ' +
          'Use BN GUI → Install API, then set `decompilator.binaryninja.python` to that interpreter.',
      };
    }
    const script = path.join(__dirname, '..', 'scripts', 'binja_decompile.py');
    ctx.progress.report({ message: 'Binary Ninja: analysing…', increment: 5 });
    const result = await run(py, {
      args: [script, ctx.uri.fsPath],
      token: ctx.token,
      onStderr: (c) => logger.warn(c),
    });
    if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
    if (result.code !== 0) {
      return {
        kind: 'failed',
        message: `Binary Ninja exited with code ${result.code}`,
        diagnostics: { stderr: result.stderr.slice(-2000) },
      };
    }
    let parsed: Record<string, string>;
    try {
      parsed = JSON.parse(result.stdout) as Record<string, string>;
    } catch (err) {
      return {
        kind: 'failed',
        message: `Binary Ninja: could not parse JSON output (${(err as Error).message})`,
      };
    }
    ctx.output.createDirectory(ctx.anchor);
    let primary: vscode.Uri | undefined;
    for (const [name, code] of Object.entries(parsed)) {
      const uri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, `${name.replace(/[^\w.-]/g, '_')}.c`),
      });
      ctx.output.writeFile(uri, Buffer.from(code, 'utf8'), {
        create: true,
        overwrite: true,
      });
      if (!primary || /main|entry/i.test(name)) primary = uri;
    }
    return primary
      ? { kind: 'tree', primaryUri: primary, language: 'cpp' }
      : { kind: 'tree' };
  }

  private async locatePython(): Promise<string | undefined> {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('binaryninja.python', '');
    if (setting) return setting;
    return (await which('python3')) ?? (await which('python'));
  }
}
```

### 3.7 `src/handlers/dotnet-ilspy-sidecar.ts` — new file

Implements the JSON-RPC-over-stdio sidecar pattern modeled on
`icsharpcode/ilspy-vscode`. The companion sidecar binary
(`tools/ilspy-sidecar/<rid>/ilspy-sidecar(.exe)`) is built in CI from a tiny
.NET 8 project referencing `ICSharpCode.Decompiler 10.0.1.8346`.

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { getLogger } from '../util/logger.js';

/**
 * .NET assembly decompiler — sidecar pattern (mirrors icsharpcode/ilspy-vscode).
 * Library: ICSharpCode.Decompiler v10.0.1.8346 (MIT).
 * API verified Context7 `/icsharpcode/ilspy` 2026-05-17.
 */
export class DotNetIlspySidecarHandler implements Handler {
  readonly id = 'dotnet-ilspy-sidecar';
  readonly displayName = 'ILSpy / ICSharpCode.Decompiler (in-process sidecar)';
  readonly formats = ['dotnet-assembly'];
  readonly priority = 100;

  async available(): Promise<boolean> {
    return (await this.locateSidecar()) !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await this.locateSidecar();
    if (!exe) {
      return {
        kind: 'failed',
        message:
          'ILSpy sidecar binary is missing. ' +
          'It ships under tools/ilspy-sidecar/<rid>/; rebuild the VSIX or set `decompilator.dotnet.sidecarPath`.',
      };
    }
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-ilspy-'));
    try {
      ctx.progress.report({ message: 'ILSpy: decompiling assembly…', increment: 5 });
      // Sidecar protocol: argv0 mode for one-shot decompile.
      //   ilspy-sidecar decompile --input <file> --output <dir> [--project] [--language-version <ver>]
      const result = await run(exe, {
        args: [
          'decompile',
          '--input', ctx.uri.fsPath,
          '--output', outDir,
          '--project',
          '--nested-directories',
          '--language-version', 'CSharp12_0',
        ],
        token: ctx.token,
        onStdout: (chunk) => {
          // Sidecar emits NDJSON progress lines: {"phase":"...","done":n,"total":m}.
          for (const line of chunk.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('{')) continue;
            try {
              const evt = JSON.parse(trimmed) as { phase?: string; done?: number; total?: number };
              if (evt.phase) {
                ctx.progress.report({
                  message: `ILSpy: ${evt.phase}` + (evt.total ? ` (${evt.done}/${evt.total})` : ''),
                  increment: evt.total && evt.total > 0 ? 95 / evt.total : 0,
                });
              }
            } catch {
              /* not JSON; ignore */
            }
          }
        },
        onStderr: (chunk) => logger.warn(chunk),
      });
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0) {
        return {
          kind: 'failed',
          message: `ILSpy sidecar exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }
      ctx.output.createDirectory(ctx.anchor);
      await ctx.output.ingestDirectory(ctx.anchor, outDir);
      // Best primary: <asm>.csproj if present, else first .cs.
      const csproj = await this.findFirst(outDir, (n) => n.endsWith('.csproj'));
      const primaryRel = csproj ?? (await this.findFirst(outDir, (n) => n.endsWith('.cs')));
      return primaryRel
        ? {
            kind: 'tree',
            primaryUri: vscode.Uri.from({
              scheme: ctx.anchor.scheme,
              path: path.posix.join(
                ctx.anchor.path,
                primaryRel.split(path.sep).join('/'),
              ),
            }),
            language: csproj ? 'xml' : 'csharp',
          }
        : { kind: 'tree' };
    } finally {
      try {
        await fs.rm(outDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private async locateSidecar(): Promise<string | undefined> {
    const override = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('dotnet.sidecarPath', '');
    if (override) return override;
    const rid =
      process.platform === 'win32'
        ? 'win-x64'
        : process.platform === 'darwin'
          ? process.arch === 'arm64' ? 'osx-arm64' : 'osx-x64'
          : 'linux-x64';
    const exe = process.platform === 'win32' ? 'ilspy-sidecar.exe' : 'ilspy-sidecar';
    const bundled = path.join(__dirname, '..', '..', 'tools', 'ilspy-sidecar', rid, exe);
    try {
      await fs.access(bundled);
      return bundled;
    } catch {
      return undefined;
    }
  }

  private async findFirst(
    root: string,
    pred: (name: string) => boolean,
  ): Promise<string | undefined> {
    const walk = async (rel: string): Promise<string | undefined> => {
      const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
      for (const e of entries) {
        const r = rel ? path.join(rel, e.name) : e.name;
        if (e.isFile() && pred(e.name)) return r;
        if (e.isDirectory()) {
          const child = await walk(r);
          if (child) return child;
        }
      }
      return undefined;
    };
    return await walk('');
  }
}
```

### 3.8 `src/handlers/dotnet-ilspycmd.ts` — new file (fallback)

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

/**
 * `ilspycmd` dotnet global tool (MIT). NuGet id `ilspycmd` 10.0.1.8346 (2026-04-27).
 * CLI flags verified Context7 `/icsharpcode/ilspy` 2026-05-17.
 */
export class DotNetIlspyCmdHandler implements Handler {
  readonly id = 'dotnet-ilspycmd';
  readonly displayName = 'ilspycmd (dotnet global tool)';
  readonly formats = ['dotnet-assembly'];
  readonly priority = 80;

  async available(): Promise<boolean> {
    return (await this.locate()) !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await this.locate();
    if (!exe) {
      return {
        kind: 'failed',
        message:
          '`ilspycmd` not on PATH. Install with `dotnet tool install -g ilspycmd` (requires the .NET 8 SDK).',
      };
    }
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-ilspycmd-'));
    try {
      ctx.progress.report({ message: 'ilspycmd: decompiling…', increment: 5 });
      const result = await run(exe, {
        args: [
          '-p',
          '--nested-directories',
          '-o', outDir,
          '-lv', 'CSharp12_0',
          ctx.uri.fsPath,
        ],
        token: ctx.token,
        onStdout: (c) => logger.trace(c),
        onStderr: (c) => logger.warn(c),
      });
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0) {
        return {
          kind: 'failed',
          message: `ilspycmd exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }
      ctx.output.createDirectory(ctx.anchor);
      await ctx.output.ingestDirectory(ctx.anchor, outDir);
      return { kind: 'tree', language: 'csharp' };
    } finally {
      try {
        await fs.rm(outDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private async locate(): Promise<string | undefined> {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('ilspycmd.path', '');
    if (setting) return setting;
    return (
      (await which(process.platform === 'win32' ? 'ilspycmd.exe' : 'ilspycmd'))
    );
  }
}
```

### 3.9 `src/handlers/java-vineflower.ts` — patch (flag name fix)

The current source passes `--threads=<n>`. Vineflower's documented long form
is `--thread-count=<n>` (verified `https://vineflower.org/usage/` 2026-05-17).
Both work today but `--thread-count` is the canonical name; the rename keeps
us aligned with upstream.

```ts
import { JavaToolHandlerBase } from './_java-tool-base.js';
import * as os from 'node:os';

/**
 * Vineflower — modern Fernflower fork.
 *
 * Repo: https://github.com/Vineflower/vineflower  (Apache-2.0)
 * Release: 1.12.0 (2026-04-29) — vineflower-1.12.0.jar 1.6 MB.
 * Invocation: `java -jar vineflower.jar [options] <inputs>+ <outDir>`
 * Options: --thread-count=<n>, --decompile-generics, --decompile-inner,
 *          --decompile-switch-expressions, --pattern-matching, --indent-string=<s>.
 */
export class JavaVineflowerHandler extends JavaToolHandlerBase {
  readonly id = 'java-vineflower';
  readonly displayName = 'Vineflower (Java decompiler)';
  readonly formats = ['java-class', 'java-jar'];
  readonly priority = 90;

  protected toolchainId(): string {
    return 'vineflower';
  }

  protected buildArgs(_jar: string, input: string, outDir: string): string[] {
    const cpus = Math.max(2, Math.min(8, os.cpus().length));
    return [
      `--thread-count=${cpus}`,
      '--decompile-generics',
      '--decompile-inner',
      '--decompile-switch-expressions',
      '--pattern-matching',
      input,
      outDir,
    ];
  }
}
```

### 3.10 `src/handlers/java-cfr.ts` — patch (silent + comments flag)

```ts
import { JavaToolHandlerBase } from './_java-tool-base.js';

/**
 * CFR — Java decompiler by Lee Benfield (MIT-style; see LICENSE).
 *
 * Repo: https://github.com/leibnitz27/cfr
 * Release: 0.152 (2021-12-11) — cfr-0.152.jar 2.2 MB.
 * Invocation: `java -jar cfr.jar <input.class|input.jar> --outputdir <dir> [--silent true]`
 */
export class JavaCfrHandler extends JavaToolHandlerBase {
  readonly id = 'java-cfr';
  readonly displayName = 'CFR (Java decompiler)';
  readonly formats = ['java-class', 'java-jar'];
  readonly priority = 80;

  protected toolchainId(): string {
    return 'cfr';
  }

  protected buildArgs(_jar: string, input: string, outDir: string): string[] {
    return [
      input,
      '--outputdir', outDir,
      '--silent', 'true',
      '--comments', 'false',
    ];
  }
}
```

### 3.11 `src/handlers/java-procyon.ts` — new file

```ts
import { JavaToolHandlerBase } from './_java-tool-base.js';

/**
 * Procyon — Java decompiler by Mike Strobel (Apache-2.0).
 * Repo: https://github.com/mstrobel/procyon
 * Release: v0.6.0 (2022-02-21) — procyon-decompiler-0.6.0.jar 2.0 MB.
 * Invocation: `java -jar procyon-decompiler.jar -o <outDir> <input>`.
 * NB: Procyon does not understand Java 19+ language features; use as a
 * last-resort fallback behind Vineflower and CFR.
 */
export class JavaProcyonHandler extends JavaToolHandlerBase {
  readonly id = 'java-procyon';
  readonly displayName = 'Procyon (Java decompiler)';
  readonly formats = ['java-class', 'java-jar'];
  readonly priority = 50;

  protected toolchainId(): string {
    return 'procyon';
  }

  protected buildArgs(_jar: string, input: string, outDir: string): string[] {
    return ['-o', outDir, input];
  }
}
```

### 3.12 `src/handlers/android-dex2jar.ts` — new file (pre-stage for Java decompilers)

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';
import { JavaVineflowerHandler } from './java-vineflower.js';

/**
 * dex2jar — converts .dex/.apk to .jar, then chains to Vineflower.
 * Repo: https://github.com/pxb1988/dex2jar @ v2.4 (2023-10-03).
 * Useful when JADX fails on heavily obfuscated APKs.
 */
export class AndroidDex2JarHandler implements Handler {
  readonly id = 'android-dex2jar';
  readonly displayName = 'dex2jar → Vineflower (fallback)';
  readonly formats = ['android-apk', 'dex'];
  readonly priority = 60; // below JADX (100)

  async available(): Promise<boolean> {
    return (await this.locate()) !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const launcher = await this.locate();
    if (!launcher) {
      return {
        kind: 'failed',
        message:
          'dex2jar not found. Install from https://github.com/pxb1988/dex2jar/releases/tag/v2.4 ' +
          'and set `decompilator.dex2jar.path`.',
      };
    }
    const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-dex2jar-'));
    const jarOut = path.join(stageDir, `${path.basename(ctx.uri.fsPath)}.jar`);
    try {
      ctx.progress.report({ message: 'dex2jar: converting…', increment: 5 });
      const conv = await run(launcher, {
        args: ['-o', jarOut, ctx.uri.fsPath],
        token: ctx.token,
        onStderr: (c) => logger.warn(c),
      });
      if (conv.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (conv.code !== 0) {
        return {
          kind: 'failed',
          message: `dex2jar exited with code ${conv.code}`,
          diagnostics: { stderr: conv.stderr.slice(-2000) },
        };
      }
      // Delegate to Vineflower for the .jar → .java pass.
      const inner: HandlerContext = {
        ...ctx,
        uri: vscode.Uri.file(jarOut),
        format: { id: 'java-jar', confidence: 1 },
      };
      return await new JavaVineflowerHandler().run(inner);
    } finally {
      try {
        await fs.rm(stageDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private async locate(): Promise<string | undefined> {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('dex2jar.path', '');
    if (setting) return setting;
    return await which(process.platform === 'win32' ? 'd2j-dex2jar.bat' : 'd2j-dex2jar.sh');
  }
}
```

### 3.13 `src/handlers/index.ts` — registration update

```ts
import type { HandlerRegistry } from '../dispatcher/registry.js';
import { CrxExtractHandler } from './crx-extract.js';
import { ZipBasedHandler } from './zip-based.js';
import { ElectronAsarHandler } from './electron-asar.js';
import { JsWebcrackHandler } from './js-webcrack.js';
import { JavaVineflowerHandler } from './java-vineflower.js';
import { JavaCfrHandler } from './java-cfr.js';
import { JavaProcyonHandler } from './java-procyon.js';
import { AndroidJadxHandler } from './android-jadx.js';
import { AndroidDex2JarHandler } from './android-dex2jar.js';
import { NativeGhidraHandler } from './native-ghidra.js';
import { NativeRetDecHandler } from './native-retdec.js';
import { NativeRizinHandler } from './native-rizin.js';
import { NativeAngrHandler } from './native-angr.js';
import { NativeIdaHandler } from './native-ida.js';
import { NativeBinaryNinjaHandler } from './native-binaryninja.js';
import { DotNetIlspySidecarHandler } from './dotnet-ilspy-sidecar.js';
import { DotNetIlspyCmdHandler } from './dotnet-ilspycmd.js';

export async function registerAllHandlers(registry: HandlerRegistry): Promise<void> {
  // Phase A — in-process, no external binaries
  registry.register(new CrxExtractHandler());
  registry.register(new ZipBasedHandler());
  registry.register(new ElectronAsarHandler());
  registry.register(new JsWebcrackHandler());

  // Phase C / Tier-1: Java + Android
  registry.register(new JavaVineflowerHandler());
  registry.register(new JavaCfrHandler());
  registry.register(new JavaProcyonHandler());
  registry.register(new AndroidJadxHandler());
  registry.register(new AndroidDex2JarHandler());

  // Phase C / Tier-1: .NET
  registry.register(new DotNetIlspySidecarHandler());
  registry.register(new DotNetIlspyCmdHandler());

  // Phase C / Tier-1: Native
  registry.register(new NativeIdaHandler());        // priority 95
  registry.register(new NativeGhidraHandler());     // priority 80
  registry.register(new NativeBinaryNinjaHandler());// priority 70
  registry.register(new NativeRetDecHandler());     // priority 60
  registry.register(new NativeRizinHandler());      // priority 50
  registry.register(new NativeAngrHandler());       // priority 40
}
```

---

## 4. Manifest fragment

The JSON file at
`docs/plans/manifest-fragments/tier1.json`
contains one `ToolManifestEntry` per bundleable tool. **Non-bundleable
tools** (Ghidra, RetDec, IDA, Binary Ninja, dnSpyEx) are intentionally
omitted — those are detected, never auto-downloaded — see the per-tool
dossier for the detection logic.

See that file for the verified URL + SHA-256 values. Any entry whose
`sha256` is `""` carries a corresponding `[VERIFY-HASH]` marker in this
markdown (specifically: the RetDec assets, which we did not download
during plan authoring).

---

## 5. Pre-flight verification checklist

| # | Command / URL | Status | Notes |
|---|---|---|---|
| 1 | `gh release view --repo NationalSecurityAgency/ghidra` | OK | Tag `Ghidra_12.1_build`, sha256 present. |
| 2 | `gh release view --repo avast/retdec` | OK | Tag `v5.0` 2022-12-08, **no `digest` on assets** — sha256s marked `[VERIFY-HASH]`. |
| 3 | `gh release view --repo rizinorg/rizin` | OK | Tag `v0.8.2`, sha256 present for every asset. |
| 4 | `gh release view --repo Vineflower/vineflower` | OK | Tag `1.12.0`, sha256 present. |
| 5 | `gh release view --repo leibnitz27/cfr` | OK | Tag `0.152` 2021-12-11; sha256 computed locally. |
| 6 | `gh release view --repo skylot/jadx` | OK | Tag `v1.5.5`, sha256 present. |
| 7 | `gh release view --repo mstrobel/procyon` | OK | Tag `v0.6.0` 2022-02-21; sha256 computed locally. |
| 8 | `gh release view --repo pxb1988/dex2jar` | OK | Tag `v2.4` 2023-10-03; sha256 computed locally. |
| 9 | `gh release view --repo icsharpcode/ILSpy` | OK | Tag `v10.0.1`, sha256 present. |
| 10 | `gh release view --repo icsharpcode/ilspy-vscode` | WARN | Repo exists; `gh release view` reports "release not found" (only git tags). README WebFetched successfully; tag `v0.24.0` visible via `gh api repos/.../tags`. |
| 11 | `gh release view --repo dnSpyEx/dnSpy` | OK | Tag `v6.5.1`. |
| 12 | Context7 `resolve-library-id "ICSharpCode.Decompiler"` | OK | Resolved to `/icsharpcode/ilspy`. |
| 13 | Context7 `query-docs /icsharpcode/ilspy` | OK | Returned `CSharpDecompiler`, `DecompilerSettings`, `ilspycmd` flags. |
| 14 | Context7 `resolve-library-id "angr"` | OK | Resolved to `/angr/angr`. |
| 15 | Context7 `query-docs /angr/angr` | OK | Returned `Project`/`CFGFast`/`Decompiler` API. |
| 16 | WebFetch `pypi.org/pypi/angr/json` | OK | Latest `9.2.215`; `requires_python >= 3.12`. |
| 17 | WebFetch `github.com/skylot/jadx/blob/master/README.md` | OK | Flags `-d, -j, --no-debug-info, …` confirmed. |
| 18 | WebFetch `github.com/skylot/jadx/wiki/Use-jadx-as-a-library` | OK | `JadxArgs` + `JadxDecompiler`, Maven group `io.github.skylot`. |
| 19 | WebFetch `github.com/leibnitz27/cfr/blob/master/README.md` | OK | `--outputdir`, `--silent`, `--comments` confirmed. |
| 20 | WebFetch `benf.org/other/cfr/usage.html` | FAIL (404) | Backed up by README; full options table marked `[VERIFY]`. |
| 21 | WebFetch `github.com/avast/retdec/blob/master/README.md` | OK | Win path `\bin\retdec-decompiler.exe` confirmed. |
| 22 | WebFetch `github.com/avast/retdec/wiki/...` | FAIL | Wiki content fails to load via WebFetch; fell back to raw source. |
| 23 | WebFetch raw `src/retdec-decompiler/retdec-decompiler.cpp` | OK | All accepted flags enumerated. |
| 24 | WebFetch `github.com/Vineflower/vineflower/blob/master/README.md` | OK | Syntax verified. |
| 25 | WebFetch `vineflower.org/usage/` | OK | Full long-flag list returned. |
| 26 | WebFetch raw `BaseDecompiler.java` | OK | Constructor + methods confirmed. |
| 27 | WebFetch `github.com/NationalSecurityAgency/ghidra/.../PyGhidra/README.md` | PARTIAL | High-level only; followed up with `src/main/py` README. |
| 28 | WebFetch `Ghidra/Features/PyGhidra/src/main/py` | OK | `pyghidra.start/open_project/program_context/analyze` API confirmed. |
| 29 | WebFetch `docs.hex-rays.com/...command-line-switches.md` | OK | `-A`, `-B`, `-S`, `-L`, `-o`, `-P+`, `-O` confirmed. |
| 30 | WebFetch `docs.binary.ninja/dev/cookbook.html` | OK | `binaryninja.load()` + license restriction confirmed. |
| 31 | WebFetch `github.com/rizinorg/rz-ghidra` | OK | `pdg`/`pdgo`/`pdgj`/`pdgx`/`pdgs` confirmed. |
| 32 | WebFetch `github.com/JetBrains/intellij-community/.../engine` | PARTIAL | No standalone artifact coords published; Fernflower marked "skip". |
| 33 | `curl https://api.nuget.org/v3-flatcontainer/icsharpcode.decompiler/index.json` | OK | Latest stable `10.0.1.8346`. |
| 34 | `curl https://api.nuget.org/v3-flatcontainer/ilspycmd/index.json` | OK | Latest stable `10.0.1.8346`. |
| 35 | `curl https://search.maven.org/...g:io.github.skylot+a:jadx-core` | OK | Latest `1.5.2`. |
| 36 | `curl https://search.maven.org/...g:org.vineflower` | FAIL (502) | Coords `org.vineflower:vineflower:1.12.0` documented from upstream `build.gradle.kts`; marked `[VERIFY]`. |
| 37 | `sha256sum cfr-0.152.jar` | OK | `f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2`. |
| 38 | `sha256sum procyon-decompiler-0.6.0.jar` | OK | `821da96012fc69244fa1ea298c90455ee4e021434bc796d3b9546ab24601b779`. |
| 39 | `sha256sum dex-tools-v2.4.zip` | OK | `ee7c45eb3c1d2474a6145d8d447e651a736a22d9664b6d3d3be5a5a817dda23a`. |

**Outstanding `[VERIFY]` items the developer must close before shipping:**

1. RetDec v5.0 asset SHA-256s (`RetDec-v5.0-Windows-Release.7z`,
   `RetDec-v5.0-macOS-Release.tar.xz`, `RetDec-v5.0-Linux-Release.tar.xz`)
   — compute via `curl … | sha256sum`.
2. Vineflower Maven Central coordinates — re-query Maven Search once
   the 502 clears, then confirm `org.vineflower:vineflower:1.12.0` resolves.
3. CFR full option table — re-fetch `benf.org/other/cfr/usage.html` once
   restored; today the README's short list is sufficient.

All other facts in this document are pinned to a live source dated
2026-05-17. Re-run the gh / Context7 / WebFetch / curl commands listed
above if any tool publishes a new release before this plan is implemented.
