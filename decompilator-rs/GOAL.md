# Goal: Decompilator-RS (Verified Rust Rewrite)

## Mission

Build **Decompilator-RS**, a fast, cross-platform (Windows, macOS, Linux) **Verified Rust** static reverse-engineering engine, thin native CLI, and zero-MCP agent skill (`SKILL.md`). It replaces heavy always-on MCP schemas and Node runtime overhead with a single statically-verified binary that unpacks and inspects "anything that doesn't open traditionally" into plain, readable files and pre-baked Markdown summaries on disk.

## Core Design Principles

1. **Strictly static ("never run the target"):** Files are read strictly as untrusted bytes. No live Frida/GDB/CDP/mitmproxy execution in core.
2. **Zero-MCP, low-token agent interface:** A tiny progressive-disclosure `SKILL.md` (~150-token header) invokes the `decompilator` CLI on demand. The CLI returns a compact JSON pointer to the SHA-256 cache folder containing `INDEX.md`, `ARCHITECTURE.md`, and unpacked/decompiled files so coding agents use their native `read_file` and `grep` tools directly on disk.
3. **Functional Core / Imperative Shell (Verified Rust 2024):**
   - `decomp-core`: pure, zero-I/O, `#![forbid(unsafe_code)]`, zero floating-point arithmetic, zero panics/unwraps. All untrusted-byte parsing, path sanitization, extraction budgets, coverage tracking, JS semantic graphs, and binary diff matching live here.
   - `decomp-io`: thin imperative shell for streaming archive extraction, SHA-256 disk caching, recursive layer unpacking, read-only external tool discovery/doctor, and persistent stdin/stdout Ghidra bridge sessions.
   - `decomp-cli`: thin CLI entrypoint (`ExitCode`, `std::io::Write`, zero-PII panic hook).
4. **Formal Verification & Anti-Cheat Gate:**
   - **Tier 1 (Kani):** Bounded panic-freedom, overflow-freedom, and functional contracts (`requires`/`ensures`) on `safe_path`, `budget`, `detect`, `native_meta`, `model_scan`, `formats`, and `diff`.
   - **Tier 2 (Verus):** Unbounded SMT invariants on extraction budget conservation and monotonic layer/ratio limits (`#[cfg(verus_keep_ghost)]`).
   - **Tier 3 (CI Gate):** Hard CI failure on `admit(`, `assume(false`, `kani::assume(false`, unreviewed `#[verifier::external_body]`, or `#[kani::should_panic]` on safety proofs.
5. **Best Static Ideas Adopted from REA (`morluto/rea`, MIT):**
   - **Honest coverage & explicit unknowns:** Every report carries `Coverage` (`Complete`, `Partial`, `Unknown`, `Unavailable`) and `limitations[]` — empty never means negative.
   - **Agent result budgets:** Hard deterministic byte/entry budgets with explicit truncation pointers instead of context blowouts.
   - **Upgraded Ghidra Bridge (`ghidra/DecompilatorBridge.java`):** Composite `dossier` (C + asm + xrefs + strings + globals in one call), `define_types` (`CParser`), `annotate_function`, `batch_rename`, `read_bytes`, `search_bytes`, `segments`, `checkpoint`, plus `ApplySeeds.java` and `NoReturnFix.java`.
   - **Modern static formats:** Safe static AI model scanner (GGUF, safetensors, static Python pickle opcode walk — never unpickled), Electron fuses, Bun `--compile`, Deno `compile`, Node SEA, Godot `.pck` (v1–4), Qt `.rcc`, SQLite headers, PE/ELF/Mach-O binary hardening & signature metadata, Go `BuildInfo`.
   - **Static JS/Electron semantic graph:** Extracts `BrowserWindow` -> `preload` -> `contextBridge` -> `ipcMain`/`ipcRenderer` -> HTTP/WS endpoints -> `child_process` -> `.node` addons into `ARCHITECTURE.md` / `architecture.json`.
   - **Two-binary / two-tree diffing:** Fast content-hash & function-body-hash pairing with explicit `matched`, `only_left`, `only_right`, and `unresolved` buckets before decompiling.

## Milestones

- [x] **M0 — Research & Architecture:** REA analysis (`../decompilator/docs/REA_RESEARCH.md`), zero-MCP CLI + Skill design, Verified Rust workspace layout.
- [x] **M1 — Verified Core, Parsers, Ghidra Bridge, CLI, Skill & Remote CI:**
  - Rust 2024 workspace (`resolver = "3"`, hardened lints, `deny.toml`, `rust-toolchain.toml`).
  - `decomp-core`: `budget`, `safe_path`, `coverage`, `detect`, `native_meta`, `model_scan`, `formats`, `js_graph`, `diff`, `proofs` (Kani + Verus).
  - `decomp-io`: SHA-256 cache + `INDEX.md`/`ARCHITECTURE.md` generator, bomb-safe streaming unpacker, recursive layer pipeline, tool doctor, persistent Ghidra session client.
  - `ghidra/`: upgraded `DecompilatorBridge.java`, `ApplySeeds.java`, `NoReturnFix.java`.
  - `decomp-cli`: `identify`, `open`, `inspect`, `diff`, `native`, `doctor` subcommands + `SKILL.md`.
  - Remote GitHub Actions CI (`.github/workflows/decompilator-rs-ci.yml`) with fmt, clippy, anti-cheat gate, nextest, Kani, Verus, deny, audit, SBOM, nightly mutants/llvm-cov, and 3-OS builds.
- [ ] **M2 — Remote CI Green & Real-Fixture Integration:** Push to `r-spring/utilities`, verify all 3 OS builds + Kani/Verus proofs + synthetic real-fixture integration tests green in GitHub Actions, iterate on any failures.
- [x] **M3 — Full Handler Parity & Optional VS Code Integration:** External decompiler runners (`crates/decomp-io/src/runners.rs` for JADX/Vineflower/CFR/ILSpy/pycdc/pycdas/WABT/7-Zip/innounp/innoextract/lessmsi/UPX + `open --external --deobf`), Ghidra `NativeAotRecover.java`, Claude-session speed upgrades (`DecompilatorBefore.java`, `DecompilatorAnalysed.java`, parallel `native decompile-all`, Windows thin-launcher detection), and optional thin VS Code adapter (`vscode-client/decompilatorClient.ts` + `docs/VSCODE_INTEGRATION.md`).
