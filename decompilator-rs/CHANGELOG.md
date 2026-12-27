# Changelog

## 0.1.0 (2026-12-27)

Initial Verified Rust release of **Decompilator-RS** — the zero-MCP static reverse-engineering CLI, formally verified parser core, upgraded Protocol 2 Ghidra bridge, and progressive-disclosure agent skill (`SKILL.md`), superseding the legacy TypeScript extension.

- **Verified Rust 2024 core (`decomp-core`):** `#![forbid(unsafe_code)]`, zero panics/unwraps, zero floating-point arithmetic, 7/7 Kani bounded proofs, Verus unbounded Z3 SMT extraction-budget conservation proofs, and CI anti-cheat proof gate.
- **Static parsers & REA-inspired analyzers:** PE/ELF/Mach-O hardening & Go `BuildInfo`, Windows thin-launcher DLL detection, safe static AI model scanner (GGUF, safetensors, static Python pickle opcode walker), Electron fuses, Bun/Deno/Node-SEA standalone JS markers, CRX2/3, ASAR, Godot PCK (v1–4), SQLite headers, static JS/Electron semantic architecture graph (`ARCHITECTURE.md`), and two-tree / two-binary symbol diffing.
- **Safe unpacking & external runners (`decomp-io`):** SHA-256 content-addressed disk cache (`INDEX.md`, `report.json`), bomb-safe & path-sanitized streaming extraction, recursive `--deep` layer unpacking, 16-tool read-only `doctor`, and no-shell timeout-bounded fallback runners (`--external`, `--deobf`) for JADX, Vineflower, CFR, ILSpy, WABT, pycdc/pycdas, 7-Zip, innounp, innoextract, lessmsi, and UPX.
- **Upgraded Ghidra scripts (`ghidra/`):** Protocol 2 `DecompilatorBridge.java` (composite `dossier`, C `define_types`, `annotate_function`, `batch_rename`, `read_bytes`, `search_bytes`, parallel `decompile_all` with 10-minute retry pass and 60-second `functions.tsv` checkpointing), `DecompilatorBefore.java` (quick-look + live progress), `DecompilatorAnalysed.java` (fast MSVC RTTI/vtable C++ classes, duplicate-name disambiguation, Go pclntab, Rust hash cleanup, MSVC `main`), `NativeAotRecover.java`, `ApplySeeds.java`, and `NoReturnFix.java`.
- **Zero-MCP agent skill & optional VS Code adapter:** `SKILL.md` for Claude Code, Codex, Antigravity, and Gemini CLI, plus zero-dependency TypeScript adapter in `vscode-client/decompilatorClient.ts`.
