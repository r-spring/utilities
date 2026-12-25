# Tier 2 — Scripting bytecode + bundled scripting EXEs

> Audience: implementors of `decompilator`.
> Scope: every Tier-2 handler that decompiles scripting bytecode
> (`.pyc`/`.pyo`, `.luac`, LuaJIT bytecode) **and** the scripting-EXE
> unpackers that feed Tier 2 (PyInstaller, py2exe, Nuitka). Also covers
> the in-process JavaScript deobfuscators / unbundlers — these are the
> single biggest UX win in the tier because they run as Node libraries
> with zero external binary.
>
> All facts in this document were verified live on 2026-05-17. Citations
> are inline. Where a fact could not be obtained from a live source, the
> token `[VERIFY: …]` flags the gap.

---

## 1 — Decision summary

`FormatId → primary handler → fallback chain`. The dispatcher tries the
primary first; on `kind: 'failed'` (or unavailable tool) it falls
through to the next entry. Bracketed `<…>` notes the source attesting
the choice.

| FormatId | Primary handler | Fallback chain | Verified via |
|---|---|---|---|
| `pyc` (Py ≤ 3.8) | `py-uncompyle6` | `py-decompyle3` → `py-pycdc` → `py-pylingual` | PyPI `uncompyle6` 3.9.3 (`requires_python` unset, supports 2.7–3.8). |
| `pyc` (Py 3.7–3.8 narrow) | `py-decompyle3` | `py-uncompyle6` → `py-pycdc` → `py-pylingual` | PyPI `decompyle3` 3.9.3. |
| `pyc` (Py 3.9–3.13) | `py-pylingual` | `py-pycdc` → `py-bytecodellm` (LLM, opt-in) | `syssec-utd/pylingual` README ("supports all released Python versions since 3.6"); GPL-3. |
| `pyc` (Py ≥ 3.14) | `py-pycdc` | `py-pylingual` (best-effort) | pycdc supports up to head; pylingual upper bound is 3.13 per README. |
| `pyo` | same as `pyc` | same | Identical container; tools accept both. |
| `pyinstaller-exe` | `py-pyinstxtractor-ng` (extract) → recurse into emitted `.pyc` | `py-pyinstxtractor-go` (extract) | `pyinstxtractor/pyinstxtractor-ng` 2026.04.07 release. |
| `py2exe-exe` | `py-unpy2exe` (extract) → recurse | none | PyPI `unpy2exe` 0.4. |
| `nuitka-exe` | `py-nuitka-extractor` (extract DLLs / assets only) | none — Nuitka compiles to native, no `.pyc` recoverable | `extremecoders-re/nuitka-extractor` README. |
| `lua-bytecode-51..54` | `lua-unluac` | `lua-luadec` | `Jeong-Min-Cho/unluac` README — supports 5.0–5.4, MIT. |
| `lua-bytecode-51` | `lua-luadec` | `lua-unluac` | `viruscamp/luadec`. |
| `luajit-bytecode` | `lua-luajit-v2` | `lua-ljd` (Python) | `marsinator358/luajit-decompiler-v2` MIT, releases `Mar_24_2024`, `Oct_23_2025`. |
| `javascript-obfuscated` | `js-webcrack` | `js-synchrony` | webcrack 2.16.0 npm + `/j4k0xb/webcrack` Context7. |
| `javascript-bundle` | `js-webcrack` | `js-wakaru` | webcrack unpacks webpack 4/5 + browserify; wakaru is Apache-2.0 alt. |
| `javascript-minified` | `js-webcrack` (unminify=true) | `js-wakaru unminify` | webcrack `unminify: true` default per Context7. |
| `js-sourcemap` | `js-shuji` | none — pure sourcemap consumer | shuji 0.8.0 npm, MIT. |
| `ruby-script` | (detection-only) | — | `syntax_tree` 6.3.0 gem is a parser/formatter, not a bytecode decompiler. |

**Tier-2 rule of thumb:** prefer in-process JS handlers (webcrack/wakaru/shuji)
because they need no external binary and no platform-specific download.
Python tools require a venv (the sidecar). Lua/LuaJIT tools are
single-file binaries.

---

## 2 — Per-tool dossiers

### pycdc / pycdas (GPL-3.0)

- Repo: `https://github.com/zrax/pycdc`
- Latest release: **no tagged releases ever published** — `gh release view --repo zrax/pycdc` → `release not found`; `gh api repos/zrax/pycdc/releases` → 0 releases.
- Pin to commit `b4289760970dbc399684f1e155ec6d1ea1cc787e` (master HEAD on 2026-04-07, via `gh api repos/zrax/pycdc/commits/master`).
- License: GPL-3.0 (`gh api repos/zrax/pycdc → license.spdx_id`).
- Asset (windows-x64): **none upstream — must build from source or self-host mirror.** Proposed mirror: `r-spring/decompilator-mirror` releases, asset name `pycdc-<short-sha>-win-x64.exe`. `sha256` → [VERIFY-HASH: compute on the mirror artifact].
- Asset (darwin/linux): same — build from source (CMake) or mirror.
- Bundleable? **Yes**, after mirror is provisioned. CMake-built single binary (~700 KB).
- CLI invocation: `pycdc <file.pyc>` (decompile to stdout); `pycdas <file.pyc>` (disassemble to stdout); to handle a marshalled-object dump add `-c -v <pyver>`. Source: `gh api repos/zrax/pycdc/readme` → README "Usage" section.
- No library API — wrap as a subprocess.
- Sources cited:
  - `gh release view --repo zrax/pycdc` (2026-05-17) → release not found
  - `gh api repos/zrax/pycdc` (license, pushed_at, default_branch)
  - `gh api repos/zrax/pycdc/readme`

### pylingual (GPL-3.0, ML-augmented)

- Repo: `https://github.com/syssec-utd/pylingual`
- Latest release: **no GitHub releases** — `gh release view --repo syssec-utd/pylingual` → `release not found`. Pin to `main` head (last push `2026-01-16T16:50:00Z` per `gh api repos/syssec-utd/pylingual`).
- License: GPL-3.0.
- PyPI install path: **the official `pylingual` PyPI slug is occupied by a stub** (PyPI `pylingual` → v0.0.1, empty `urls`, unrelated author "Douglas Adam Smith II" per `https://pypi.org/pypi/pylingual/json`). **The original prompt's package name `pylingual-decompiler` is also unpublished** — `https://pypi.org/pypi/pylingual-decompiler/json` returned HTTP 404. **Therefore install from the git repo, not PyPI:** `pip install "git+https://github.com/syssec-utd/pylingual.git@main"`. [VERIFY: track whether the project publishes a real wheel in the future.]
- Asset (windows-x64): N/A — Python source distribution only; sidecar venv handles install.
- Bundleable? **No** (large ML model weights pulled on first run; requires Python 3.12 per README).
- CLI invocation: `pylingual [OPTIONS] [FILES]...` with `-o/--out-dir PATH`, `-v/--version <pyver>`, `-q/--quiet`. Source: `https://raw.githubusercontent.com/syssec-utd/pylingual/main/README.md` (fetched 2026-05-17).
- Library API: not advertised as a stable importable API — invoke as a subprocess.
- Sources cited:
  - `gh release view --repo syssec-utd/pylingual` → release not found
  - `https://pypi.org/pypi/pylingual/json` (v0.0.1 stub)
  - `https://pypi.org/pypi/pylingual-decompiler/json` (404)
  - `https://raw.githubusercontent.com/syssec-utd/pylingual/main/README.md`

### uncompyle6 (GPL-3.0)

- Repo: `https://github.com/rocky/python-uncompyle6`
- Latest release: **3.9.3** (PyPI upload 2025-09-29T11:24:43Z per `https://pypi.org/pypi/uncompyle6/3.9.3/json`).
- License: GPL-3.0.
- Wheel — universal py3, sha256:
  - `uncompyle6-3.9.3-py3-none-any.whl` → `c2b059147afb97498b6cc42eb14bd09dea23f513aee957f461d0ab84a02d3c36`
  - `uncompyle6-3.9.3.tar.gz` → `78b764d4c843b0455fb39db6deb421a48d5d3ebb846537ba6444afe107c4ebc1`
- `requires_python`: not specified (supports Python 2.7–3.8 per project).
- CLI invocation: `uncompyle6 <file.pyc>` (decompile to stdout); `-o <dir>` writes to a directory.
- Library API: `from uncompyle6.main import decompile_file; decompile_file(filename, out_stream)` — *exposed but unstable across point releases*. Prefer the CLI.
- Install via the sidecar venv: `pip install uncompyle6==3.9.3`.
- Sources cited: `https://pypi.org/pypi/uncompyle6/json`, `https://pypi.org/pypi/uncompyle6/3.9.3/json`.

### decompyle3 (GPL-3.0)

- Repo: `https://github.com/rocky/python-decompile3`
- Latest release: **3.9.3** (PyPI 2025-10-01).
- License: GPL-3.0.
- Wheel — py3, sha256:
  - `decompyle3-3.9.3-py3-none-any.whl` → `8e648e8e20b91e2e96780befd0771c9e872fede9c13015032128b6502750b11d`
  - `decompyle3-3.9.3.tar.gz` → `66cedaea6b998b3711cdc9993254e91e692bc45d18da7e309acade4f3b15173f`
- CLI invocation: `decompyle3 <file.pyc>` (decompile to stdout). Source: PyPI long-description.
- Install via the sidecar venv: `pip install decompyle3==3.9.3`.
- Sources cited: `https://pypi.org/pypi/decompyle3/json`.

### xdis (GPL-2.0)

- Repo: `https://github.com/rocky/python-xdis`
- Latest release: **6.3.0** (PyPI upload 2026-03-30 per `https://pypi.org/pypi/xdis/6.3.0/json`).
- Wheel — py3, sha256: `xdis-6.3.0-py3-none-any.whl` is **not in the latest 6.3.0 distribution** — wheels are tagged by Python minor (`py310`, `py311`, …, `py313`). Pin per minor:
  - `xdis-6.3.0-py312-none-any.whl` → `5eca081e4d33d077068d3da28330965ad4cc1f11da32f11773950aa492bad223`
  - `xdis-6.3.0-py313-none-any.whl` → `d799030c7da0869e52be2feee80a7a74eb17ab2648a734a54f3ad3e6c9ba003e`
  - `xdis-6.3.0.tar.gz` → `e78e3e7a0e2d31ac64c084afc782a0a233da06ac05002c42a0e17000ac51dcaa`
- CLI invocation: `pydisasm <file.pyc>` (disassembler).
- Role in this extension: dependency of `pyinstxtractor-ng` (already vendored inside its prebuilt binary), and a fallback magic-byte inspector when we need to identify a `.pyc` whose Python version is missing.
- Sources cited: `https://pypi.org/pypi/xdis/json`, `https://pypi.org/pypi/xdis/6.3.0/json`.

### ByteCodeLLM (GPL-3.0, ML)

- Repo: `https://github.com/cyberark/ByteCodeLLM`
- Latest release: **v1.0.0** (2024-11-20, per `gh release view`).
- Assets (no upstream digest published — GitHub release API returned `"digest": null` for all three):
  - `ByteCodeLLM-Windows-x64.zip` (27,995,894 bytes) — `https://github.com/cyberark/ByteCodeLLM/releases/download/v1.0.0/ByteCodeLLM-Windows-x64.zip` — sha256 [VERIFY-HASH: `curl -sL <url> -o /tmp/x && sha256sum /tmp/x`].
  - `ByteCodeLLM-Linux-x64.zip` (107,520,157 bytes) — sha256 [VERIFY-HASH].
- Bundleable? **Strongly recommend opt-in**, not auto-download — needs to talk to a local LLM (HuggingFace / Ollama / local-weights) per README.
- CLI invocation: `ByteCodeLLM.py --path <input> --output <dir> --type pyc --llm <name>`.
- Workflow: invokes `pycdc` for incomplete decompile, then asks the LLM to fill `# WARNING: Decompyle incomplete` regions. Therefore depends on a working `pycdc` binary (we already plan to ship one).
- Sources cited:
  - `gh release view --repo cyberark/ByteCodeLLM`
  - `https://raw.githubusercontent.com/cyberark/ByteCodeLLM/main/README.md`

### pyinstxtractor-ng (GPL-3.0)

- Repo: `https://github.com/pyinstxtractor/pyinstxtractor-ng`
- Latest release: **2026.04.07** (`gh release view`).
- Assets (digests embedded in the release JSON — published by GitHub on upload):
  - `pyinstxtractor-ng.exe` (7,948,061 bytes, win-x64) → sha256 `d19488732ff8237f5a1ed47d2a3d36620077975854854102e65837c5aad69ca5` — `https://github.com/pyinstxtractor/pyinstxtractor-ng/releases/download/2026.04.07/pyinstxtractor-ng.exe`
  - `pyinstxtractor-ng` (14,560,280 bytes, linux-x64) → sha256 `3bbe30d2996e2003bfce2a189a66a4566a0035326cd21a22d2bd88c0938a13b9`
  - `pyinstxtractor-ng` darwin-arm64 / darwin-x64: **not published upstream** — Mac users will fall back to `pip install pyinstxtractor-ng` in the sidecar venv. [VERIFY: optionally mirror a darwin build.]
- Bundleable? **Yes** — true single-file PyInstaller-frozen binary.
- CLI invocation (verified from README):
  ```
  pyinstxtractor-ng <filename>           # default: extract to <filename>_extracted
  pyinstxtractor-ng -d <filename>        # --one-dir
  pyinstxtractor-ng -i <filename>        # --info, no extraction
  ```
- Output: a directory `<input>_extracted/` next to the input, containing `.pyc` files we then funnel back through the dispatcher.
- Sources cited:
  - `gh release view --repo pyinstxtractor/pyinstxtractor-ng`
  - `https://raw.githubusercontent.com/pyinstxtractor/pyinstxtractor-ng/master/README.md`

### pyinstxtractor-go (GPL-3.0, fallback)

- Repo: `https://github.com/pyinstxtractor/pyinstxtractor-go`
- Latest release: **2023.10.07** — `gh release view` returned the release but `"assets": []` (no binaries attached). Therefore we cannot auto-download a prebuilt; either build from source (Go) or skip.
- Recommendation: **do not bundle**. Use only as a documentation-time fallback note. If a user needs it, document `go install github.com/pyinstxtractor/pyinstxtractor-go@latest`.
- Sources cited: `gh release view --repo pyinstxtractor/pyinstxtractor-go`.

### nuitka-extractor (MIT)

- Repo: `https://github.com/extremecoders-re/nuitka-extractor`
- Latest release: **2024.01.11** (`gh release view`).
- Assets (no digest in release API — `"digest": null`):
  - `nuitka-extractor.exe` (3,782,144 bytes) — `https://github.com/extremecoders-re/nuitka-extractor/releases/download/2024.01.11/nuitka-extractor.exe` — sha256 [VERIFY-HASH].
  - `nuitka-extractor` (3,452,928 bytes, linux-x64) — sha256 [VERIFY-HASH].
- Bundleable? **Yes** — drop-in single binary, MIT-permissive.
- CLI invocation: `nuitka-extractor.exe <file>` → emits sibling directory with DLLs / shared libs / assets. **Important:** Nuitka compiles to native code, so this extracts *binary assets only* — no `.pyc` recovery is possible. Surface this in handler `message` output.
- Sources cited:
  - `gh release view --repo extremecoders-re/nuitka-extractor`
  - `https://raw.githubusercontent.com/extremecoders-re/nuitka-extractor/main/README.md`

### unpy2exe (MIT)

- Repo: `https://github.com/matiasb/unpy2exe`
- Latest release: **0.4** (PyPI 2018-04-06, per WebFetch).
- Wheel: `unpy2exe-0.4-py2.py3-none-any.whl` → sha256 `393ebc1e51d0ba8fe7027d83fc3f506682effd7a5e9aefab0a5ca8d9af6b5eb9`.
- Bundleable? **No** — install through the sidecar venv (`pip install unpy2exe==0.4`).
- CLI invocation: `unpy2exe.py <input.exe> -o <out_dir>` (CLI script installed by the wheel; on Windows the entry point is `unpy2exe.exe` or `python -m unpy2exe`). [VERIFY: confirm `entry_points` once installed — PyPI metadata listed CLI as `unpy2exe.py`.]
- py2exe targets are end-of-life Python 2 / early 3.x — this is rare-tail support.
- Sources cited: `https://pypi.org/pypi/unpy2exe/json`.

### unluac (Jeong-Min-Cho fork, MIT)

- Repo: `https://github.com/Jeong-Min-Cho/unluac`
- Latest release: **no GitHub releases** (`gh release list --repo Jeong-Min-Cho/unluac` → empty). Pin to `main` head; commit-pin manifested below.
- License: MIT (README states "MIT License - see license.txt").
- Other forks evaluated:
  - `HansWessels/unluac` — last pushed 2015-07-11; stale.
  - `viruscamp/unluac` — "Unofficial mirror" with no releases.
  - `scratchminer/unluac` — Playdate-specific.
  - **Decision:** prefer Jeong-Min-Cho/unluac because it (a) is actively maintained (last push 2026-05-15), (b) carries an MIT license (most forks are "NOASSERTION"), and (c) explicitly supports 5.0–5.4 with a documented bugfix history.
- Asset (cross-platform): **none upstream — build a JAR from source.** Mirror plan:
  - Build with `javac -d build src/unluac/Main.java && jar cfm unluac.jar MANIFEST.MF -C build .`
  - Upload to `r-spring/decompilator-mirror`, asset name `unluac-<short-sha>.jar`.
  - sha256 → [VERIFY-HASH: compute on the mirror artifact].
- Bundleable? **Yes** as a JAR (~150 KB). Requires Java; reuse `JavaToolHandlerBase`.
- CLI invocation: `java -jar unluac.jar <input.luac>` (stdout = `.lua` source). Options: `--opmap <file>`, `--disassemble`, `--version`. Source: `https://raw.githubusercontent.com/Jeong-Min-Cho/unluac/main/README.md`.
- Sources cited:
  - `gh search repos unluac`
  - `gh release list --repo Jeong-Min-Cho/unluac`
  - `gh api repos/Jeong-Min-Cho/unluac/contents/README.md`

### luadec (Lua, fallback)

- Repo: `https://github.com/viruscamp/luadec`
- Latest release: **0 releases** (`curl -sL https://api.github.com/repos/viruscamp/luadec/releases` → empty array). Last push 2024-02-25.
- License: `gh api repos/viruscamp/luadec → license: null` ⇒ **license unspecified upstream**. Per project README (Lua 5.0 origin) it is distributed under the Lua/MIT license — *but the GitHub repo has no LICENSE file*. **Action: ship as opt-in only, with a banner warning the user that license metadata is missing.** [VERIFY: contact upstream or pick an alternative if formal redistribution rights are required.]
- Asset: **none** — must compile from C source on each platform. Recommendation: keep this as a fallback the user must opt-in to (point at a system `luadec` binary via setting).
- CLI invocation: `luadec <file.luac>` (stdout = Lua source) [VERIFY: confirm by reading the C `main()` or a freshly compiled binary — README was not retrievable raw, returned 404].
- Sources cited:
  - `curl -sL https://api.github.com/repos/viruscamp/luadec/releases`
  - `gh api repos/viruscamp/luadec`

### luajit-decompiler-v2 (MIT)

- Repo: `https://github.com/marsinator358/luajit-decompiler-v2`
- License: **MIT** (`gh api repos/.../contents/LICENSE` → base64-decoded confirms "MIT License / LuaJIT Decompiler v2 / Copyright (C) 2023 marsinator358"). The `gh api` `license.spdx_id` of `NOASSERTION` is misleading — GitHub's license detector did not classify the LICENSE file, but the text is standard MIT.
- Latest release: **`Oct_23_2025`** (per `https://api.github.com/repos/marsinator358/luajit-decompiler-v2/releases`). Two releases total: `Mar_24_2024`, `Oct_23_2025`.
- Asset (windows-x64):
  - From `Mar_24_2024`: `luajit-decompiler-v2.exe` (287,232 bytes) → sha256 `d98fedf8041df653904db28a1daaf65ce355487307ae49c573ae94491140bb6a` — `https://github.com/marsinator358/luajit-decompiler-v2/releases/download/Mar_24_2024/luajit-decompiler-v2.exe`
  - From `Oct_23_2025`: `luajit-decompiler-v2-cod.exe` (289,280 bytes) → sha256 `b4b74169951805fb7da2ee2c9743c31909509c9e7e1bb6d457c97bfe8d606634` — `https://github.com/marsinator358/luajit-decompiler-v2/releases/download/Oct_23_2025/luajit-decompiler-v2-cod.exe` (the `-cod` suffix indicates a Call-of-Duty-specific build per [VERIFY] — the generic build is the `Mar_24_2024` one).
  - **Decision: pin the generic `Mar_24_2024` build** for the default toolchain manifest. Expose the `-cod` build only behind a setting.
- Asset (darwin / linux): **none** — Windows-only release. On other platforms the handler is unavailable; fall back to `ljd`.
- Bundleable? **Yes** (Windows only), single 287 KB exe.
- CLI invocation: drag-and-drop or `luajit-decompiler-v2.exe <input>` (output written by default into an `output/` folder next to the exe); use `-?` to show options. Source: `gh api repos/marsinator358/luajit-decompiler-v2/contents/README.md`.
- Sources cited:
  - `gh release view --repo marsinator358/luajit-decompiler-v2`
  - `gh api repos/marsinator358/luajit-decompiler-v2`
  - `gh api repos/.../contents/LICENSE`
  - `https://api.github.com/repos/marsinator358/luajit-decompiler-v2/releases`

### ljd (GPL-3.0, LuaJIT fallback)

- Repo: `https://github.com/Dr-MTN/luajit-decompiler` (the user-named "Dr-MTN fork"; confirmed via `gh search repos luajit-decompiler` and `gh api repos/Dr-MTN/luajit-decompiler`).
- Last push: 2020-05-15 (stale).
- License: GPL-3.0 (confirmed via `gh api`).
- Asset: none — Python source only.
- Bundleable? **No** — install through the sidecar venv from git (`pip install "git+https://github.com/Dr-MTN/luajit-decompiler.git"`).
- CLI invocation: `python -m ljd <input>` [VERIFY: confirm module entrypoint after install — README not retrieved].
- Use as a **cross-platform LuaJIT fallback** for macOS / Linux where `luajit-decompiler-v2.exe` is unavailable.
- Sources cited:
  - `gh search repos luajit-decompiler`
  - `gh api repos/Dr-MTN/luajit-decompiler`

### webcrack (MIT) — primary JavaScript handler

- Repo: `https://github.com/j4k0xb/webcrack`
- npm package: `webcrack` — **latest 2.16.0** (`npm view webcrack version`).
- License: MIT (`npm view webcrack license`).
- Engines: `>=22.0.0 <23 || >=24.0.0 <25` — **important**: webcrack 2.16 refuses to load on Node 23 or Node ≥ 25. The VS Code runtime must satisfy this. (`npm view webcrack engines` via fetched package.json).
- Dependencies (required, not optional):
  - `isolated-vm@^6.1.2` — native C++ addon, requires Visual Studio Build Tools on Windows / Xcode CLT on macOS / `build-essential` on Linux. **The current `js-webcrack.ts` comment claims `isolated-vm` is optional; that is wrong for v2.16. Update the handler's user-facing error to reflect this.**
- Library API (verified from `dist/index.d.ts` — fetched from `https://unpkg.com/webcrack@2.16.0/dist/index.d.ts`):
  ```ts
  export interface WebcrackResult {
    code: string;
    bundle: Bundle | undefined;
    save(path: string): Promise<void>;
  }
  export interface Options {
    jsx?: boolean;          // default true
    unpack?: boolean;       // default true
    deobfuscate?: boolean;  // default true
    unminify?: boolean;     // default true
    mangle?: boolean | ((id: string) => boolean);
    plugins?: Partial<Record<Stage, Plugin[]>>;
    mappings?: (m: Matchers) => Record<string, m.Matcher<unknown>>;
    sandbox?: Sandbox;
    onProgress?: (progress: number) => void;
  }
  export declare function webcrack(code: string, options?: Options): Promise<WebcrackResult>;
  ```
- `save(path)` writes:
  - `deobfuscated.js` — single-file deobfuscated output
  - `bundle.json` — bundle metadata (type, module ids)
  - `index.js`, `1.js`, `2.js`, … — extracted webpack/browserify modules
  (Verified via Context7 `/j4k0xb/webcrack` → "Save Unpacked Bundles with Webcrack".)
- The `onProgress` callback (0–100) is the right hook to drive `ctx.progress.report({ increment })`. The existing handler does not use it.
- Sources cited:
  - `npm view webcrack version|license|engines|dependencies|exports`
  - `https://unpkg.com/webcrack@2.16.0/dist/index.d.ts`
  - Context7: `/j4k0xb/webcrack`

### wakaru (Apache-2.0) — JavaScript secondary

- Repo: `https://github.com/pionxzh/wakaru`
- npm packages on the registry:
  - `@wakaru/cli` — **latest 1.0.0** (Rust binary launcher; `npm view @wakaru/cli`).
  - `@wakaru/unpacker` — **0.1.2**.
  - `@wakaru/unminify` — **0.2.2**.
- License: Apache-2.0.
- The `@wakaru/cli@1.0.0` package is a thin Node shim that picks a platform-specific binary from one of the optional deps:
  - `@wakaru/cli-win32-x64@1.0.0` (tarball `https://registry.npmjs.org/@wakaru/cli-win32-x64/-/cli-win32-x64-1.0.0.tgz`, integrity `sha512-I5OnCqaePGtQLvHabzAOCUIv/pzuIuOIX3kdJfZvx47+vLHs0hvox1oLS73fJF4aNh8x8iBozqCVJuUfaPmqhA==`, shasum `acad4da4cd949cab500a3048a132480f0fb4aed3`)
  - `@wakaru/cli-darwin-arm64@1.0.0`
  - `@wakaru/cli-linux-x64@1.0.0`
  - Bin shim (`bin/wakaru`) verified via `https://unpkg.com/@wakaru/cli@1.0.0/bin/wakaru`.
- CLI invocation (verified via Context7 `/pionxzh/wakaru`):
  ```
  npx @wakaru/cli all      <files...> --output <dir> --force
  npx @wakaru/cli unpacker <files...> --output <dir>
  npx @wakaru/cli unminify <files...> --output <dir>
  ```
- Library API (`@wakaru/unminify`, verified from `dist/index.d.ts`):
  ```ts
  export function runDefaultTransformationRules<P>(
    fileInfo: FileInfo,        // jscodeshift FileInfo: { path, source }
    params?: P,
  ): Promise<{ path: string; code: string; timing: Timing }>;
  ```
- Prefer the **CLI** (Rust-fast) for end-to-end "all", and the **library** for in-process incremental unminify.
- Sources cited:
  - `npm view @wakaru/cli|@wakaru/unpacker|@wakaru/unminify`
  - `https://unpkg.com/@wakaru/cli@1.0.0/package.json`
  - `https://registry.npmjs.org/@wakaru/cli-win32-x64/1.0.0`
  - Context7: `/pionxzh/wakaru`

### shuji (MIT) — sourcemap-driven unmin

- Repo: `https://github.com/paazmaya/shuji`
- npm package: `shuji` — **latest 0.8.0** (ESM, `"type": "module"`, `engines.node: ">=14.15.0"`).
- License: MIT.
- Dependencies: `fs-extra@11.2.0`, `optionator@0.9.3`, `source-map@0.7.4`.
- Library API (verified via Context7 `/paazmaya/shuji`):
  ```js
  import shuji from 'shuji';
  // returns Array<[filename, content]>
  const pairs = await shuji('bundle.min.js.map', { verbose: false, preserve: true });
  ```
- The input file path may point to either a `.map` file, a `.js` with an inline base64 sourcemap, or a `.js` with a trailing `//# sourceMappingURL=` reference.
- CLI: `shuji <file>`.
- Sources cited:
  - `npm view shuji`
  - `https://unpkg.com/shuji@0.8.0/package.json`
  - Context7: `/paazmaya/shuji`

### synchrony / deobfuscator (GPL-3.0)

- Repo: `https://github.com/relative/synchrony`
- npm package: **`deobfuscator`** — latest 2.4.5 (`npm view deobfuscator version`), license `GPL-3.0-only`, bin `synchrony` → `dist/cli.js`.
- Bundleable? **No** — wrap as `npx deobfuscator <input>` (or install as an `optionalDependency` and shell out).
- Use only as a fallback after `js-webcrack` fails, because GPL-3 contaminates the extension's redistribution if compiled in. Run as a subprocess so the licence boundary is clean.
- Sources cited: `npm view deobfuscator`.

### syntax_tree (Ruby, MIT) — detection-only

- Gem: `syntax_tree` — latest **6.3.0**, MIT, home `https://github.com/kddnewton/syntax_tree` (verified via `https://rubygems.org/api/v1/gems/syntax_tree.json`).
- This is **not** a bytecode decompiler — it is a parser + AST formatter for `.rb` source. Ruby has no widely-deployed bytecode decompiler (YARV bytecode is not commonly distributed). **Wire only a detection-only entry** that, on `ruby-yarv-bytecode` (a custom marshalled-iseq dump), surfaces a polite "no decompiler available" `kind: 'failed'` with a message pointing the user at RubyVM::InstructionSequence#disasm.
- Sources cited: `https://rubygems.org/api/v1/gems/syntax_tree.json`.

---

## 3 — Handler skeletons

All handlers below conform to `Handler` from `src/dispatcher/types.ts`
(read for this plan) and `JavaToolHandlerBase` from
`src/handlers/_java-tool-base.ts`. They consume `run()` from
`src/util/process.ts`.

### `src/handlers/py-pycdc.ts`

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { getLogger } from '../util/logger.js';
import { resolveTool } from '../toolchain/manager.js'; // assumed: returns absolute path or undefined

export class PyPycdcHandler implements Handler {
  readonly id = 'py-pycdc';
  readonly displayName = 'pycdc (Decompyle++)';
  readonly formats = ['pyc', 'pyo'];
  // pycdc beats nothing on Py ≤ 3.8 but is the only option for 3.13+
  readonly priority = 60;

  async available(): Promise<boolean> {
    return (await resolveTool('pycdc')) !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await resolveTool('pycdc');
    if (!exe) {
      return {
        kind: 'failed',
        message:
          'pycdc binary not available. Upstream zrax/pycdc has no tagged releases; ' +
          'the extension mirror has not been provisioned yet. Build from source or set decompilator.python.pycdcPath.',
      };
    }

    const outFile = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-pycdc-')),
      'out.py',
    );
    try {
      ctx.progress.report({ message: 'pycdc: decompiling…', increment: 10 });
      const result = await run(exe, {
        args: [ctx.uri.fsPath],
        token: ctx.token,
        onStderr: (chunk) => logger.warn(`[pycdc] ${chunk}`),
      });
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0 && result.stdout.length === 0) {
        return {
          kind: 'failed',
          message: `pycdc exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }
      await fs.writeFile(outFile, result.stdout, 'utf8');

      ctx.output.createDirectory(ctx.anchor);
      const target = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, 'out.py'),
      });
      await ctx.output.writeFile(target, Buffer.from(result.stdout, 'utf8'));
      return { kind: 'single', primaryUri: target, language: 'python' };
    } finally {
      try {
        await fs.rm(path.dirname(outFile), { recursive: true, force: true });
      } catch {}
    }
  }
}
```

### `src/handlers/py-uncompyle6.ts`

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';
import { PythonSidecarManager } from '../toolchain/python-sidecar.js';

export class PyUncompyle6Handler implements Handler {
  readonly id = 'py-uncompyle6';
  readonly displayName = 'uncompyle6 (Py ≤ 3.8)';
  readonly formats = ['pyc', 'pyo'];
  readonly priority = 100; // beats pycdc on Py ≤ 3.8

  async available(): Promise<boolean> {
    return await PythonSidecarManager.instance().ensureTool('uncompyle6');
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    // Only attempt on Py ≤ 3.8.
    const py = (ctx.format.details?.['pythonVersion'] as string | undefined) ?? '';
    if (py && !/^(2\.|3\.[0-8])/.test(py)) {
      return { kind: 'failed', message: `uncompyle6 does not support Python ${py}` };
    }

    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-u6-'));
    try {
      ctx.progress.report({ message: 'uncompyle6: decompiling…', increment: 10 });
      const result = await PythonSidecarManager.instance().runInVenv(
        'uncompyle6',
        ['-o', outDir, ctx.uri.fsPath],
        { token: ctx.token, onStderr: (c) => logger.warn(c) },
      );
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0) {
        return {
          kind: 'failed',
          message: `uncompyle6 exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }
      ctx.output.createDirectory(ctx.anchor);
      await ctx.output.ingestDirectory(ctx.anchor, outDir);
      // uncompyle6 writes <basename>.py
      const base = path.basename(ctx.uri.fsPath, path.extname(ctx.uri.fsPath));
      const primary = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, `${base}.py`),
      });
      return { kind: 'tree', primaryUri: primary, language: 'python' };
    } finally {
      try { await fs.rm(outDir, { recursive: true, force: true }); } catch {}
    }
  }
}
```

### `src/handlers/py-decompyle3.ts`

Mirror of the above, swapping `'uncompyle6'` → `'decompyle3'` and the
priority to `95` (slightly lower than uncompyle6 because its Python
support window is narrower).

### `src/handlers/py-pylingual.ts`

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';
import { PythonSidecarManager } from '../toolchain/python-sidecar.js';

export class PyPylingualHandler implements Handler {
  readonly id = 'py-pylingual';
  readonly displayName = 'pylingual (Py 3.6–3.13)';
  readonly formats = ['pyc', 'pyo'];
  readonly priority = 90; // tops pycdc on 3.9–3.13

  async available(): Promise<boolean> {
    // pylingual is git-installed (no published PyPI wheel as of 2026-05-17);
    // PythonSidecarManager handles git VCS specifiers.
    return await PythonSidecarManager.instance().ensureTool('pylingual', {
      vcs: 'git+https://github.com/syssec-utd/pylingual.git@main',
    });
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-pylingual-'));
    try {
      ctx.progress.report({ message: 'pylingual: loading model…', increment: 5 });
      const args = ['-o', outDir, '-q'];
      const py = ctx.format.details?.['pythonVersion'] as string | undefined;
      if (py) args.push('-v', py);
      args.push(ctx.uri.fsPath);
      const result = await PythonSidecarManager.instance().runInVenv(
        'pylingual',
        args,
        { token: ctx.token, onStderr: (c) => logger.warn(c) },
      );
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0) {
        return {
          kind: 'failed',
          message: `pylingual exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }
      ctx.output.createDirectory(ctx.anchor);
      await ctx.output.ingestDirectory(ctx.anchor, outDir);
      return { kind: 'tree' };
    } finally {
      try { await fs.rm(outDir, { recursive: true, force: true }); } catch {}
    }
  }
}
```

### `src/handlers/py-pyinstxtractor.ts`

Drives `pyinstxtractor-ng` to extract a PyInstaller exe, then **does
not** decompile inline — instead it leaves the resulting `.pyc` tree in
the memfs and returns `kind: 'tree'`. The dispatcher's per-file
re-detection then picks the appropriate `.pyc` handler on the user's
next click.

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { getLogger } from '../util/logger.js';
import { resolveTool } from '../toolchain/manager.js';

export class PyPyInstXtractorHandler implements Handler {
  readonly id = 'py-pyinstxtractor-ng';
  readonly displayName = 'pyinstxtractor-ng (PyInstaller extractor)';
  readonly formats = ['pyinstaller-exe'];
  readonly priority = 100;

  async available(): Promise<boolean> {
    return (await resolveTool('pyinstxtractor-ng')) !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await resolveTool('pyinstxtractor-ng');
    if (!exe) return { kind: 'failed', message: 'pyinstxtractor-ng not installed' };

    // pyinstxtractor-ng writes <basename>_extracted next to the *input* —
    // we copy the input into a temp dir to keep the workspace clean.
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-pyixng-'));
    try {
      const stagedInput = path.join(workDir, path.basename(ctx.uri.fsPath));
      await fs.copyFile(ctx.uri.fsPath, stagedInput);
      ctx.progress.report({ message: 'pyinstxtractor-ng: extracting…', increment: 10 });
      const result = await run(exe, {
        args: [stagedInput],
        cwd: workDir,
        token: ctx.token,
        onStderr: (c) => logger.warn(c),
      });
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0) {
        return {
          kind: 'failed',
          message: `pyinstxtractor-ng exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }
      const extracted = `${stagedInput}_extracted`;
      ctx.output.createDirectory(ctx.anchor);
      await ctx.output.ingestDirectory(ctx.anchor, extracted);
      return { kind: 'tree' };
    } finally {
      try { await fs.rm(workDir, { recursive: true, force: true }); } catch {}
    }
  }
}
```

### `src/handlers/py-nuitka-extractor.ts`

Same structure as `py-pyinstxtractor.ts`, calling `nuitka-extractor`
with `args: [stagedInput]`. Surface a deliberate **caveat in the
handler result**:

```ts
return {
  kind: 'tree',
  message:
    'Nuitka compiles Python to native code. Extraction recovers DLLs and bundled assets only — no .pyc files are produced. Native decompilation would require Ghidra/IDA on the inner shared library.',
};
```

### `src/handlers/py-unpy2exe.ts`

Runs in the sidecar venv:

```ts
const result = await PythonSidecarManager.instance().runInVenv(
  'unpy2exe',
  [ctx.uri.fsPath, '-o', outDir],
  { token: ctx.token },
);
```

then ingests `outDir`.

### `src/handlers/lua-unluac.ts`

```ts
import type { HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { JavaToolHandlerBase } from './_java-tool-base.js';

export class LuaUnluacHandler extends JavaToolHandlerBase {
  readonly id = 'lua-unluac';
  readonly displayName = 'unluac (Lua 5.0–5.4)';
  readonly formats = ['lua-bytecode', 'lua-bytecode-50', 'lua-bytecode-51', 'lua-bytecode-52', 'lua-bytecode-53', 'lua-bytecode-54'];
  readonly priority = 100;

  protected toolchainId(): string { return 'unluac'; }

  // unluac prints to stdout — but JavaToolHandlerBase assumes a tool that writes
  // to outDir. Override `run()` to capture stdout into a file.
  protected buildArgs(_jar: string, input: string, _outDir: string): string[] {
    return [input];
  }

  protected override primaryLanguage = 'lua';
}
```

**Caveat:** `JavaToolHandlerBase.run()` assumes the tool writes files
into `outDir`; unluac writes Lua source to **stdout**. Either (a)
extend the base class with a `redirectStdoutTo?: string` hook or (b)
keep `LuaUnluacHandler` as a standalone class that doesn't extend
`JavaToolHandlerBase`. The cleanest path is option (a) — add an
optional protected `protected redirectStdoutToFile?(outDir: string): string | undefined`
hook; when defined, the base class collects stdout into that file
instead of streaming to the logger.

### `src/handlers/lua-luajit-v2.ts`

Windows-only. Uses `resolveTool('luajit-decompiler-v2')`. The exe
writes to an `output/` directory relative to its own location, so the
handler copies it into a temp working directory first:

```ts
const workDir = await fs.mkdtemp(...);
await fs.copyFile(exe, path.join(workDir, 'luajit-decompiler-v2.exe'));
await fs.copyFile(ctx.uri.fsPath, path.join(workDir, 'input.bin'));
const result = await run(path.join(workDir, 'luajit-decompiler-v2.exe'), {
  args: ['input.bin'],
  cwd: workDir,
  token: ctx.token,
});
// then ingest workDir/output/
```

### `src/handlers/js-webcrack.ts` (supersedes existing)

The existing file claims `isolated-vm` is optional. **It is not** for
webcrack ≥ 2.16 (verified via `npm view webcrack dependencies`).

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';

interface WebcrackResult { code: string; bundle?: unknown; save(path: string): Promise<void>; }
interface WebcrackOptions {
  jsx?: boolean; unpack?: boolean; deobfuscate?: boolean; unminify?: boolean;
  mangle?: boolean | ((id: string) => boolean);
  onProgress?: (p: number) => void;
}
type WebcrackFn = (code: string, opts?: WebcrackOptions) => Promise<WebcrackResult>;

export class JsWebcrackHandler implements Handler {
  readonly id = 'js-webcrack';
  readonly displayName = 'Deobfuscate / unbundle JavaScript (webcrack)';
  readonly formats = ['javascript-bundle', 'javascript-obfuscated', 'javascript-minified', 'javascript'];
  readonly priority = 100;

  async available(): Promise<boolean> { return (await loadWebcrack()) !== undefined; }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const fn = await loadWebcrack();
    if (!fn) {
      return {
        kind: 'failed',
        message:
          'webcrack is not installed. It is an optional dependency because it requires the ' +
          'native isolated-vm addon (needs Visual Studio Build Tools on Windows, Xcode CLT on macOS, ' +
          "build-essential on Linux). Run 'npm install webcrack' in the extension's runtime directory.",
      };
    }
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-wc-'));
    try {
      ctx.progress.report({ message: 'reading source…', increment: 5 });
      const src = await fs.readFile(ctx.uri.fsPath, 'utf8');
      ctx.progress.report({ message: 'running webcrack…', increment: 5 });
      const result = await fn(src, {
        onProgress: (p) => ctx.progress.report({ message: `webcrack ${p|0}%`, increment: 0 }),
      });
      await result.save(tmpDir);
      ctx.output.createDirectory(ctx.anchor);
      await ctx.output.ingestDirectory(ctx.anchor, tmpDir);
      // Entry-point order per webcrack docs: deobfuscated.js then index.js
      for (const name of ['deobfuscated.js', 'index.js']) {
        const cand = vscode.Uri.from({
          scheme: ctx.anchor.scheme,
          path: path.posix.join(ctx.anchor.path, name),
        });
        try { await ctx.output.stat(cand); return { kind: 'tree', primaryUri: cand, language: 'javascript' }; }
        catch { /* try next */ }
      }
      return { kind: 'tree' };
    } catch (err) {
      logger.error(`js-webcrack failed: ${(err as Error).message}`);
      return { kind: 'failed', message: (err as Error).message };
    } finally {
      try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

async function loadWebcrack(): Promise<WebcrackFn | undefined> {
  try {
    // @ts-expect-error optional dep
    const mod = await import('webcrack');
    return mod.webcrack as WebcrackFn;
  } catch {
    return undefined;
  }
}
```

### `src/handlers/js-wakaru.ts`

Wraps the `@wakaru/cli` Rust binary as a subprocess (rather than the
TypeScript libs, which require jscodeshift's `FileInfo` plumbing the
extension doesn't otherwise need):

```ts
const result = await run('npx', {
  args: ['-y', '@wakaru/cli', 'all', ctx.uri.fsPath, '--output', outDir, '--force'],
  token: ctx.token,
});
```

### `src/handlers/js-shuji.ts`

ES-module-only import:

```ts
const shuji = (await import('shuji')).default;
const pairs = await shuji(ctx.uri.fsPath, { verbose: false, preserve: true });
for (const [filename, content] of pairs as Array<[string, string]>) {
  const target = vscode.Uri.from({
    scheme: ctx.anchor.scheme,
    path: path.posix.join(ctx.anchor.path, filename),
  });
  await ctx.output.writeFile(target, Buffer.from(content, 'utf8'));
}
```

### `src/handlers/js-synchrony.ts`

```ts
const result = await run('npx', {
  args: ['-y', 'deobfuscator', ctx.uri.fsPath, '-o', outFile],
  token: ctx.token,
});
```

---

## 4 — `PythonSidecarManager` implementation

Lives at `src/toolchain/python-sidecar.ts`. Handles venv provisioning,
pip install, and `runInVenv()` exec. Cross-platform (`Scripts\` on
Windows, `bin/` elsewhere).

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { run, type RunResult } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

export interface EnsureToolOptions {
  /** PyPI version pin (default: latest). Mutually exclusive with `vcs`. */
  version?: string;
  /** A pip VCS spec, e.g. `git+https://github.com/foo/bar.git@main`. */
  vcs?: string;
  /** Extra pip args (e.g. `['--pre']`). */
  pipArgs?: readonly string[];
}

/**
 * Provisions a venv in `globalStorageUri/python-sidecar/` and installs Python
 * decompiler tools on demand. A single venv is reused across tools so the
 * import-time cost is paid once.
 */
export class PythonSidecarManager {
  private static _instance: PythonSidecarManager | undefined;
  private venvDir: string | undefined;
  private installed = new Set<string>();
  private initPromise: Promise<void> | undefined;

  static instance(): PythonSidecarManager {
    if (!this._instance) this._instance = new PythonSidecarManager();
    return this._instance;
  }

  /** Wire this once from extension activate(). */
  configure(globalStorage: vscode.Uri): void {
    this.venvDir = path.join(globalStorage.fsPath, 'python-sidecar');
  }

  /** Public API: ensure the venv exists and `tool` is importable as a CLI. */
  async ensureTool(tool: string, opts: EnsureToolOptions = {}): Promise<boolean> {
    if (!this.venvDir) {
      getLogger().error('PythonSidecarManager.configure() was not called');
      return false;
    }
    if (this.installed.has(tool)) return true;
    await this.ensureVenv();
    const ok = await this.pipInstall(tool, opts);
    if (ok) this.installed.add(tool);
    return ok;
  }

  /** Run a CLI entry point inside the venv. */
  async runInVenv(
    tool: string,
    args: readonly string[],
    options: { token?: vscode.CancellationToken; onStderr?: (s: string) => void } = {},
  ): Promise<RunResult> {
    if (!this.venvDir) throw new Error('venv not configured');
    const exe = this.venvBin(tool);
    return run(exe, {
      args,
      env: this.venvEnv(),
      token: options.token,
      onStderr: options.onStderr,
    });
  }

  // -- internals ---------------------------------------------------------

  private async ensureVenv(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const venvDir = this.venvDir!;
      try {
        await fs.access(this.venvBin('python'));
        return; // already exists
      } catch { /* needs creation */ }

      const python = await this.locateSystemPython();
      if (!python) throw new Error(
        'No system Python found. Install Python 3.10+ and ensure `python` (or `python3`) is on PATH, ' +
        'or set decompilator.python.path.',
      );
      await fs.mkdir(path.dirname(venvDir), { recursive: true });
      const result = await run(python, {
        args: ['-m', 'venv', '--upgrade-deps', venvDir],
      });
      if (result.code !== 0) {
        throw new Error(`python -m venv failed: ${result.stderr.slice(-500)}`);
      }
    })();
    return this.initPromise;
  }

  private async pipInstall(tool: string, opts: EnsureToolOptions): Promise<boolean> {
    const logger = getLogger();
    const pip = this.venvBin('pip');
    const target = opts.vcs ?? (opts.version ? `${tool}==${opts.version}` : tool);
    const args = [
      'install',
      '--disable-pip-version-check',
      '--no-input',
      '--prefer-binary',
      ...(opts.pipArgs ?? []),
      target,
    ];
    const result = await run(pip, { args, env: this.venvEnv() });
    if (result.code !== 0) {
      logger.error(`pip install ${target} failed: ${result.stderr.slice(-500)}`);
      return false;
    }
    return true;
  }

  private async locateSystemPython(): Promise<string | undefined> {
    const setting = vscode.workspace.getConfiguration('decompilator').get<string>('python.path', '');
    if (setting) return setting;
    for (const cand of ['python3', 'python']) {
      const w = await which(cand);
      if (w) return w;
    }
    return undefined;
  }

  private venvBin(name: string): string {
    const isWin = process.platform === 'win32';
    const dir = isWin ? 'Scripts' : 'bin';
    const ext = isWin && !name.endsWith('.exe') ? '.exe' : '';
    return path.join(this.venvDir!, dir, `${name}${ext}`);
  }

  private venvEnv(): NodeJS.ProcessEnv {
    const isWin = process.platform === 'win32';
    const dir = isWin ? 'Scripts' : 'bin';
    const sep = isWin ? ';' : ':';
    return {
      ...process.env,
      VIRTUAL_ENV: this.venvDir!,
      PATH: `${path.join(this.venvDir!, dir)}${sep}${process.env['PATH'] ?? ''}`,
      // Strip PYTHONHOME — its presence breaks venv resolution per PEP 405.
      PYTHONHOME: undefined,
    };
  }
}
```

Verification notes:
- The `python -m venv` invocation works back to Python 3.3; the `--upgrade-deps` flag (used here) requires Python 3.9+. The `requires_python` chain for our tools makes ≥ 3.10 the practical floor (pylingual specifically demands 3.12 per its README).
- The `Scripts\` vs `bin/` selection follows the standard `venv` layout (PEP 405).
- Stripping `PYTHONHOME` is a common foot-gun fix — leaving it set causes the venv's `sys.prefix` to be ignored.

---

## 5 — Manifest fragment

Written to `docs/plans/manifest-fragments/tier2.json`. Shape conforms
to `ToolManifestEntry` from `src/toolchain/types.ts` (read for this
plan). Hashes flagged `VERIFY-HASH` need a curl-and-sha256 pass before
ship; the `pyinstxtractor-ng` and `luajit-decompiler-v2` digests came
straight from the GitHub release API and are good to go.

See the JSON file for the full content.

---

## 6 — Pre-flight checklist

Each verification we ran for this plan, with result:

| Query | Status | Notes |
|---|---|---|
| `gh release view --repo zrax/pycdc` | ✅ confirmed-absent | 0 releases; pin to commit `b4289760970dbc399684f1e155ec6d1ea1cc787e`. |
| `gh release view --repo syssec-utd/pylingual` | ✅ confirmed-absent | 0 releases. |
| `WebFetch https://pypi.org/pypi/pylingual-decompiler/json` | ⚠ 404 | Package name does not exist on PyPI. |
| `WebFetch https://pypi.org/pypi/pylingual/json` | ⚠ stub | v0.0.1 unrelated; install from git. |
| `WebFetch https://pypi.org/pypi/uncompyle6/3.9.3/json` | ✅ | Got wheel sha256s. |
| `WebFetch https://pypi.org/pypi/decompyle3/json` | ✅ | 3.9.3, sha256s captured. |
| `WebFetch https://pypi.org/pypi/xdis/6.3.0/json` | ✅ | per-Python-minor wheels with sha256s. |
| `WebFetch https://pypi.org/pypi/unpy2exe/json` | ✅ | 0.4 from 2018. |
| `gh release view --repo pyinstxtractor/pyinstxtractor-ng` | ✅ | 2026.04.07; sha256 digests present in API. |
| `gh release view --repo pyinstxtractor/pyinstxtractor-go` | ⚠ no-binaries | Release tag exists but `"assets": []`. |
| `gh release view --repo extremecoders-re/nuitka-extractor` | ✅ | 2024.01.11; digests null (manual hash needed). |
| `gh release view --repo cyberark/ByteCodeLLM` | ✅ | v1.0.0 zips; digests null. |
| `gh release view --repo Jeong-Min-Cho/unluac` | ⚠ confirmed-absent | 0 releases; mirror a JAR. |
| `gh search repos unluac` | ✅ | Surveyed forks; chose Jeong-Min-Cho. |
| `gh api repos/viruscamp/luadec` | ⚠ no-license | License field null; ship opt-in only. |
| `gh release view --repo marsinator358/luajit-decompiler-v2` | ✅ | Two releases; pinned `Mar_24_2024`. |
| `gh api repos/marsinator358/luajit-decompiler-v2/contents/LICENSE` | ✅ | Confirms MIT text despite NOASSERTION SPDX. |
| `npm view webcrack version/license/engines/dependencies` | ✅ | 2.16.0 MIT; isolated-vm is required, not optional. |
| `https://unpkg.com/webcrack@2.16.0/dist/index.d.ts` | ✅ | Got full `Options` + `WebcrackResult` signatures. |
| `npm view @wakaru/cli` + `@wakaru/unminify` + `@wakaru/unpacker` | ✅ | Versions `1.0.0` / `0.2.2` / `0.1.2`. |
| `https://registry.npmjs.org/@wakaru/cli-win32-x64/1.0.0` | ✅ | Got integrity sha512. |
| `npm view shuji` | ✅ | 0.8.0, MIT, ESM. |
| `npm view deobfuscator` | ✅ | 2.4.5, GPL-3-only (note licence boundary). |
| Context7 `/j4k0xb/webcrack` | ✅ | Confirmed `webcrack(code, options)` signature + `save()` output layout. |
| Context7 `/pionxzh/wakaru` | ✅ | CLI invocation patterns. |
| Context7 `/paazmaya/shuji` | ✅ | `shuji(input, opts) → [filename, content][]`. |
| `https://rubygems.org/api/v1/gems/syntax_tree.json` | ✅ | 6.3.0 MIT — but parser only, not a decompiler. |

**Outstanding `[VERIFY-HASH]` items** (need curl + sha256 before
shipping the manifest):

- `nuitka-extractor.exe` / `nuitka-extractor` (linux)
- `ByteCodeLLM-Windows-x64.zip` / `ByteCodeLLM-Linux-x64.zip`
- The mirrored `pycdc-<sha>-win-x64.exe` and `unluac-<sha>.jar` (once
  the mirror is built)

**Outstanding `[VERIFY]` items** (need follow-up reading):

- `unpy2exe` console-script entry point (PyPI metadata said
  `unpy2exe.py` — install once and confirm).
- `Dr-MTN/luajit-decompiler` CLI module path (`python -m ljd`?).
- `luadec` CLI flag set (README fetch failed — confirm against
  freshly compiled binary).
- Whether `luajit-decompiler-v2-cod.exe` is a CoD-specific build vs.
  the generic latest (release title is generic; suffix suggests
  game-specific).
