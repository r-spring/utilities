# Changelog

## 0.1.0 (2026-12-10)

Renamed from "Decompiler Pro" to **Decompilator**.

- Extension name `decompilator`, display name "Decompilator", publisher
  `r-spring`; extension id is now `r-spring.decompilator`.
- Command ids `decompiler-pro.*` are now `decompilator.*`; the command
  category is "Decompilator".
- Settings `decompilerPro.*` are now `decompilator.*`. The extension was never
  published, so nothing is migrated.
- Virtual filesystem scheme `decompiler-pro:` is now `decompilator:`; the
  workspace folder and output channel are named "Decompilator".
- AI tool names are now `decompilator_decompile` and
  `decompilator_detectFormat`.
- Repository moved to https://github.com/r-spring/decompilator; `repository`,
  `bugs` and `homepage` in `package.json` point there.
- README rewritten to match the code: what works today, what needs an
  external tool, what is not reachable or not built yet, and how to install
  from source.
- Docs and plans use the new name.

## 0.0.1 (2026-05-17)

- First scaffold: dispatcher, format detection, in-memory output filesystem,
  CRX / ZIP / Electron `.asar` / webcrack handlers, and Java (JADX, Vineflower,
  CFR) and Ghidra handlers that use tools you install yourself.
- Implementation plan for all four format tiers in `docs/`.
