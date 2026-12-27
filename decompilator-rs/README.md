# Decompilator-RS

**Decompilator-RS** is a fast, cross-platform (Windows, macOS, Linux) **Verified Rust** static reverse-engineering engine, thin native CLI (`decompilator`), and zero-MCP agent skill (`SKILL.md`).

It unpacks and inspects binaries, containers, bundles, archives, and AI model files strictly statically ("never run the target") into readable files plus pre-baked `INDEX.md` and `ARCHITECTURE.md` summaries inside a content-addressed SHA-256 cache folder.

See [GOAL.md](GOAL.md) for the full design rationale, REA-inspired static analysis features, and milestone roadmap.

## Verified Rust Architecture

Decompilator-RS splits its codebase into a formally verified pure core and a thin I/O shell (Rust 2024, `resolver = "3"`, `#![forbid(unsafe_code)]`, zero panics/unwraps, zero floats, overflow checks enabled in release):

| Crate | Role | Verification |
| --- | --- | --- |
| `crates/decomp-core` | Pure, zero-I/O parsers, hostile-path sanitizer (`SafeRelPath`), zip-bomb/depth/byte `BudgetTracker`, honest `Coverage` & `Limitation` reporting, native hardening/Go BuildInfo, safe AI model/pickle scanner, container parsers (ASAR, CRX, SQLite, Godot PCK, Electron fuses, standalone JS), JS/Electron semantic graph, and tree/symbol diffing. | Kani bounded proofs (`cargo kani`), Verus unbounded SMT invariants (`verus`), anti-cheat proof gate, `cargo-mutants`, `cargo-llvm-cov`. |
| `crates/decomp-io` | Thin imperative shell: SHA-256 cache management, streaming bomb-safe extraction, recursive layer pipeline, `INDEX.md` / `ARCHITECTURE.md` generation, external tool discovery (`doctor`), safe no-shell external runners (`runners.rs`: JADX/Vineflower/CFR/ILSpy/WABT/pycdc/7-Zip/innounp/innoextract/lessmsi/UPX), Windows thin-launcher detection, and persistent headless Ghidra bridge client (`decompile_all`, dossier, types, annotations). | Cross-platform unit + synthetic real-fixture integration tests (`cargo-nextest`). |
| `ghidra/` | Headless Ghidra Protocol 2 bridge (`DecompilatorBridge.java`), quick-look + live progress (`DecompilatorBefore.java`), fast MSVC RTTI/vtable C++ class & Go/Rust/MSVC-main recovery (`DecompilatorAnalysed.java`), `.NET NativeAOT` recovery (`NativeAotRecover.java`), `ApplySeeds.java`, `NoReturnFix.java`. | Ghidra 11.x/12.x pure-Java scripts. |
| `vscode-client/` | Optional zero-dependency TypeScript adapter (`decompilatorClient.ts`) + [`docs/VSCODE_INTEGRATION.md`](docs/VSCODE_INTEGRATION.md) for `r-spring.decompilator`. | Strict TS JSON parity with `decomp-cli`. |
| `crates/decomp-cli` | Thin `decompilator` binary (`ExitCode`, locked `std::io::Write`, zero-PII panic hook, 32 KiB default agent output budget). | Workspace lints (`clippy -D warnings`), 3-OS release builds. |

## CLI Commands

```bash
# 1. Identify format, magic, and detection coverage
decompilator identify <path> [--max-bytes 32768] [--json]

# 2. Unpack safely into a SHA-256 cache directory (with optional recursive layers & external runners)
decompilator open <path> [--deep] [--external] [--deobf] [--cache-dir <dir>] [--max-depth 8] [--json]

# 3. Run pure static inspectors (bounded 64 MiB read)
decompilator inspect <native|model|fuses|standalone|sqlite|crx|asar|pck|js-graph> <path> [--json]

# 4. Diff two directories, two files, or two JSON SymbolEntry arrays
decompilator diff <left> <right> [--symbols] [--json]

# 5. Query the persistent headless Ghidra bridge
decompilator native --program <path> [--ghidra-home <dir>] [--java <bin>] \
  [--scripts-dir <dir>] [--project-dir <dir>] [--json] \
  <info|functions|dossier|decompile|decompile-all|xrefs|strings|read-bytes|search-bytes|segments|rename|define-types|annotate>

# 6. Check external tool availability (Ghidra, Java, etc.)
decompilator doctor [--json]
```

## Zero-MCP Agent Skill

Instead of loading dozens of always-on MCP tool schemas into context, point Claude Code, Codex, Antigravity, or Gemini CLI at [`SKILL.md`](SKILL.md):

1. Idle context cost is a compact ~150-token header.
2. The agent runs `decompilator identify` and `decompilator open --deep --json`.
3. The CLI returns paths to `cache_dir`, `INDEX.md`, and `ARCHITECTURE.md` alongside explicit `coverage` and `limitations`.
4. The agent inspects the unpacked files directly on disk using its own native file-read and search tools.

## Remote CI & Verification

Builds, tests, proofs, and supply-chain checks run in GitHub Actions ([`.github/workflows/decompilator-rs-ci.yml`](../.github/workflows/decompilator-rs-ci.yml)):

- **Static & Anti-Cheat Gate:** `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, and a hard gate rejecting `admit(`, `assume(false`, `kani::assume(false`, `#[verifier::external_body]`, or `#[kani::should_panic]` in `crates/`.
- **Tests & Release Binaries:** 3-OS matrix (`ubuntu-latest`, `windows-latest`, `macos-latest`) via `cargo-nextest` and release binary artifact uploads.
- **Formal Proofs:** `cargo kani -p decomp-core` and Verus verification of `crates/decomp-core/src/proofs.rs`.
- **Supply Chain & Fault Quality:** `cargo-deny`, `cargo-audit`, CycloneDX SBOM, plus scheduled/manual `cargo-mutants` and `cargo-llvm-cov`.
