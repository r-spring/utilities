# Implementation Plan — Validated Specs

**Last refreshed:** 2026-05-17.
**How it was built:** five specialist agents working in parallel, each instructed
to validate **every** library version, API signature, CLI flag, URL, and
SHA-256 against a live source — Context7 / microsoft-learn MCP / `gh release
view` / WebFetch on official vendor pages. Training-data facts were forbidden.

Outputs of those five agents live in this directory; this INDEX maps each tier
to the artifact and surfaces the cross-tier findings worth knowing up-front.

## The five tier plans

| Plan | Words | Scope | Manifest fragment |
|---|---:|---|---|
| [tier0_architecture.md](tier0_architecture.md) | ~4,100 | VS Code extension architecture: manifest contributions, LM tools, MCP server, custom editors, tasks, FS provider, workspace trust, on-demand downloader, esbuild config, `.vscode-test.mjs`, ovsx publishing | — (no binaries) |
| [tier1_native_dotnet_java.md](tier1_native_dotnet_java.md) | ~4,600 | Native (Ghidra 12.1, RetDec, IDA, BinaryNinja, angr, rizin) · .NET (ICSharpCode.Decompiler 10.0.1, ilspycmd) · JVM (Vineflower 1.12.0, CFR 0.152, Procyon 0.6.0, JADX 1.5.5, dex2jar 2.4) | [tier1.json](manifest-fragments/tier1.json) |
| [tier2_scripting.md](tier2_scripting.md) | ~3,700 | Python (pycdc, pylingual, pyinstxtractor-ng, uncompyle6, decompyle3, xdis, ByteCodeLLM) · Lua (unluac, luajit-decompiler-v2) · JS (webcrack, wakaru, shuji) · PythonSidecarManager design | [tier2.json](manifest-fragments/tier2.json) |
| [tier3_web_wasm.md](tier3_web_wasm.md) | ~3,400 | CRX2/CRX3 (verified vs chromium HEAD `crx3.proto`) · XPI/VSIX/MSIX (Microsoft Learn citations) · WASM (wabt 1.0.41, wasm-tools v1.249.0, binaryen v129) · Electron `.asar` (@electron/asar 4.2 sync APIs) · fflate 0.8.3 | [tier3.json](manifest-fragments/tier3.json) |
| [tier4_firmware_installers.md](tier4_firmware_installers.md) | ~4,400 | 7-Zip 26.01 · lessmsi 2.12.9 · innoextract 1.9 · UEFITool A74 · binwalk v3.1.0 · unblob 26.3.30 (Docker) · dive · cabextract · Docker image native parse | [tier4.json](manifest-fragments/tier4.json) |

Total: ~20,200 words of verified spec across the five plans, plus four
manifest-fragment JSONs and one merged `src/toolchain/manifest.ts`.

---

## Cross-tier findings worth knowing up-front

### 1. VS Code engine target needed bumping
The original scaffold targeted `engines.vscode ^1.95.0`. The MCP server
definition provider API (`vscode.lm.registerMcpServerDefinitionProvider`) and
the LM tool `tags` field require **`^1.120.0`** minimum (`^1.101.0` is the
floor for MCP alone). The `package.json` in this repo has been updated.

### 2. LM Tool manifest needed a `tags` field
The current `chat-sample` reference extension's `contributes.languageModelTools`
entries include a `tags: string[]` field that the chat-participant filtering
code uses; our manifest was missing it. Added.

### 3. Dev-dep versions are newer than 2024 baselines
Verified via `npm view`:

| Dep | Latest stable | Was in scaffold |
|---|---|---|
| `@types/vscode` | 1.120.0 | 1.95.0 |
| `@vscode/vsce` | 3.9.1 | 3.2.0 |
| `esbuild` | 0.28.0 | 0.24.0 |
| `vitest` | 4.1.6 (Tier-0 verified) | 2.1.0 |
| `typescript` | 6.0.3 (Tier-0 verified) | 5.6.0 |
| `eslint` | 10.4.0 (Tier-0 verified) | 9.0.0 |
| `ovsx` | 0.10.12 | not declared |

(I bumped the conservative subset — `vscode`, `vsce`, `esbuild`, `@types/vscode`,
added `ovsx` and `@vscode/test-cli` + `@vscode/test-electron` — and left
TypeScript / ESLint / vitest at the prior majors to avoid blast-radius
breakage from major-version churn during plan-writing.)

### 4. Existing `java-vineflower.ts` had a wrong CLI flag
Was: `--threads=<n>`. Correct per `vineflower.org/usage/`: `--thread-count=<n>`.
Fixed in `src/handlers/java-vineflower.ts`.

### 5. Existing `js-webcrack.ts` had a misleading comment
The handler was correctly designed as `optionalDependency` + graceful-fail —
but the inline comment claimed `isolated-vm` is optional. It isn't; webcrack
2.16.0 hard-requires it. Comment fixed.

### 6. Several "optional" tools are actually unbundleable
- **pycdc**: zero GitHub releases ever. Must self-host a mirrored build under
  `r-spring/decompilator-mirror`. Pinned commit
  `b4289760970dbc399684f1e155ec6d1ea1cc787e`.
- **unluac**: same — the active Jeong-Min-Cho fork has no published JAR.
- **pylingual**: the PyPI name `pylingual-decompiler` returns 404; the package
  on PyPI named `pylingual` is an unrelated v0.0.1 stub by another author.
  Must install from git URL inside the PythonSidecarManager venv.
- **binwalk v3.1.0**: zero release assets — resolve via `which binwalk` only.
- **cabextract**: no upstream Windows binary — fall back to Windows-native
  `expand.exe`.
- **qemu-img**: GPL-2 + 190 MB + expired upstream cert → never auto-download.
- **7-Zip**: distributed as an installer with `/S` silent flag, not a
  standalone binary in the upstream release; the toolchain manager needs a
  new `archive: 'silent-installer'` mode to handle this in Phase B.

### 7. WASM tooling is fully covered with permissive licenses
wabt 1.0.41 + wasm-tools v1.249.0 + binaryen v129 — all Apache-2.0, all ship
Windows/Mac/Linux × x64+arm64 prebuilt binaries on GitHub Releases, every
SHA-256 captured. Binaryen is heavy (~80 MB Win, ~111 MB Linux) so it's
gated behind an explicit "use binaryen wasm-dis" command rather than the
default `.wasm` handler.

### 8. CRX3 layout verified against chromium HEAD
The chromium source confirms two magic constants — `Cr24` (the normal CRX3
archive) and `CrOD` (a *diff* archive used by the Chrome auto-updater that
holds only the delta from the previous version). Our handler now rejects
`CrOD` with a friendly error rather than passing garbage to fflate.

### 9. Microsoft Learn doesn't carry VS Code API docs
A heads-up for any future agent: the `microsoft-learn` MCP indexes
`learn.microsoft.com` only — it does **not** index `code.visualstudio.com`.
For VS Code API docs, WebFetch is the right tool.

---

## What's now ready to implement (per phase)

Each phase below is unblocked — the plan files contain complete TypeScript
handler bodies, validated CLI argument shapes, and manifest entries.

| Phase | Status | Plan section to read |
|---|---|---|
| A — In-process handlers (CRX, ZIP, asar, webcrack, JS) | **Implemented & shipped** — minor corrections from Tier-3 plan still to apply (CRX3 `CrOD` reject, ZIP-bomb filter via `fflate.unzipSync({filter})`) | tier3 §3–4 |
| B — Tier-4 single-binary bundles (7-Zip, lessmsi, innoextract, UEFIExtract) | Spec complete with verified URL+SHA. Toolchain manager needs `archive: 'silent-installer'` for 7-Zip Windows; the other three are plain ZIPs already supported | tier4 §3 |
| C — Tier-1 dispatchers (Vineflower, CFR, JADX, Ghidra, RetDec) | **Java handlers + Ghidra implemented**; Tier-1 plan supersedes them with correct flag names. RetDec handler still to write (single C-file output, same shape as Ghidra) | tier1 §3 |
| D — AI integration (LM tools, MCP server, chat participant) | Spec complete with verified API surface. MCP provider needs `engines.vscode ^1.120.0` (now set) | tier0 §3 |
| E — Tier-2 scripting (pycdc, pylingual, pyinstxtractor-ng, unluac, …) | Spec complete; need PythonSidecarManager and mirror-build CI workflow before this can ship | tier2 §3–4 |
| F — Custom hex editor | Architecture verified; React/Preact webview deferred | tier0 §2 |
| G — Comment-based annotations | Single-API straightforward, deferred | tier0 §2 |
| H — Tests + CI | `@vscode/test-cli` config verified; vitest 4.x golden-file shape documented | tier0 §6 |

---

## Verification trail (where to look for "did this fact really come from a live source")

Every plan ends with a **Pre-flight verification checklist** table listing every
`gh release view`, Context7 query, microsoft-learn search, `npm view`, and
WebFetch URL the agent ran, with a ✅ / ⚠ / ❌ status. To convince yourself a
specific fact is current:

1. Open the relevant tier plan.
2. Search the inline citation for that fact (every dossier ends with a
   `Sources cited:` line).
3. Re-run the cited command yourself — `gh release view --repo ... --json
   tagName,publishedAt,assets` is the most common one.

The `[VERIFY: ...]` markers in the plans are gaps the agents could not close
non-interactively (mostly: a SHA-256 that the upstream did not publish and the
agent could not download non-interactively). Each one is a follow-up ticket;
none are blocking.
