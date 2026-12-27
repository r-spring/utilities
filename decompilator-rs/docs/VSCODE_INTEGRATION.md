# Integrating Decompilator-RS into `r-spring.decompilator` (VS Code)

This guide explains how the published VS Code extension (`r-spring.decompilator`, v0.6.0) can opt in to the Verified Rust `decompilator` binary via [`vscode-client/decompilatorClient.ts`](../vscode-client/decompilatorClient.ts) without disturbing existing Node-based behavior.

## 1. Opt-In Configuration (`package.json`)

Gate the Rust engine behind an explicit user setting defaulting to `"node"`:

```json
{
  "decompilator.engine": {
    "type": "string",
    "enum": ["node", "rust"],
    "default": "node",
    "scope": "application",
    "description": "Backend engine. 'rust' routes supported static commands through the verified native decompilator binary."
  },
  "decompilator.rustBinaryPath": {
    "type": "string",
    "default": "",
    "scope": "application",
    "description": "Optional absolute path to the native decompilator executable. When empty, searches extension storage then PATH."
  }
}
```

Use `"scope": "application"` for both settings so an untrusted workspace's `.vscode/settings.json` cannot point `decompilator.rustBinaryPath` at an attacker-supplied executable.

## 2. Instantiating `DecompilatorRsClient`

Copy or import `vscode-client/decompilatorClient.ts` (zero npm dependencies; uses `node:child_process` and `node:path` only):

```ts
import * as vscode from "vscode";
import {
  DecompilatorRsClient,
  DecompilatorTruncatedError,
  type OpenOutcome,
} from "./decompilatorClient";

function createRustClient(): DecompilatorRsClient {
  const cfg = vscode.workspace.getConfiguration("decompilator");
  const configured = cfg.get<string>("rustBinaryPath", "").trim();
  return new DecompilatorRsClient({
    binaryPath: configured || "decompilator",
    timeoutMs: 120_000,
    // UI callers can raise --max-bytes above the 32 KiB agent default when needed.
    maxBytes: 256 * 1024,
  });
}
```

Wire VS Code `CancellationToken` to `AbortSignal`:

```ts
function signalFromToken(token: vscode.CancellationToken): AbortSignal {
  const controller = new AbortController();
  token.onCancellationRequested(() => controller.abort());
  return controller.signal;
}
```

## 3. Command Mapping

| VS Code Command (`r-spring.decompilator`) | Title | `DecompilatorRsClient` Call | Notes |
| --- | --- | --- | --- |
| `decompilator.detectFormat` | Identify File Format | `client.identify(filePath, { signal })` | Safe in Restricted Mode; displays `matches`, `coverage`, `findings`, `limitations`. |
| `decompilator.decompile` | Decompile | `client.open(filePath, { deep: false, cacheDir, signal })` | Returns `OpenOutcome` (`cache_dir`, `index_md`, optional `architecture_md`, `layers_opened`). |
| `decompilator.decompileDeeply` | Decompile Deeply (Look Inside Everything) | `client.open(filePath, { deep: true, cacheDir, maxDepth, signal })` | Recursively unpacks nested containers up to `maxDepth` (default `8`) with zip-bomb/cycle guards. |
| `decompilator.manageTools` | Manage Tools | `client.doctor({ signal })` | Read-only discovery of Java, Ghidra, JADX, ILSpy, 7-Zip, innounp, lessmsi, UPX, pycdc, WABT, Rizin. |
| *(Optional)* Static Inspector | Inspect Binary / Model / Fuses / JS Graph | `client.inspect(kind, filePath, { signal })` | Runs bounded (64 MiB) pure-Rust inspectors (`native`, `model`, `fuses`, `standalone`, `sqlite`, `crx`, `asar`, `pck`, `js-graph`). |
| *(Optional)* Compare Artifacts | Diff Trees / Files / Symbols | `client.diff(left, right, { symbols, signal })` | Content-hash tree diff, file pair diff, or anti-guessing symbol table matching. |
| *(Optional)* Ghidra Dossier | Native Function Dossier | `client.nativeDossier({ program, projectDir, ... }, target)` | Queries persistent stdin/stdout `#DCB` Protocol 2 Ghidra bridge for C + asm + xrefs + strings. |

### Handling `OpenOutcome` and `--max-bytes` Truncation

- Open `outcome.index_md` (and `outcome.architecture_md` when present) in the existing report/virtual filesystem view, and point the Decompilator Results tree at `outcome.cache_dir`.
- Surface `outcome.coverage` (`complete` / `partial` / `unknown` / `unavailable`) and every item in `outcome.limitations` in the summary header so empty or partial results are never presented as clean negatives.
- If a huge report triggers `DecompilatorTruncatedError`, inspect `err.envelope.original_bytes` and either open the on-disk artifacts (`report.json`, `INDEX.md`, `architecture.json`) directly from `cache_dir` or retry that call with a higher per-call `maxBytes`.
- When `outcome.layers_opened === 0` for a format whose external decompiler is not yet wired into the Rust engine (e.g. legacy handlers during Milestone 3 rollout), fall back cleanly to the existing Node handler.

## 4. Workspace Trust & Security Guarantees

1. **Workspace Trust (`capabilities.untrustedWorkspaces: "limited"`):**
   - **Restricted Mode (untrusted workspace):** Permit `identify`, `doctor`, and reading already-cached results. Do not invoke `open` with external tools or `nativeDossier` until `vscode.workspace.isTrusted` is `true`.
   - **Application-scoped binary path:** Keep `decompilator.rustBinaryPath` at `"scope": "application"` so workspace settings cannot hijack the binary path.
2. **No Shell Execution:** `DecompilatorRsClient` invokes `child_process.execFile(..., { shell: false, windowsHide: true })` and passes `"--"` before positional targets so untrusted filenames or symbol names are never interpreted by a shell or as CLI flags.
3. **Zero Network & Strictly Static:**
   - The `decompilator` binary never executes targets, opens listening sockets, downloads tools, or sends telemetry.
   - `nativeDossier` communicates with headless Ghidra exclusively over authenticated stdin/stdout pipes (`DECOMPILATOR_BRIDGE_TOKEN`), opening zero localhost ports.
   - All archive extraction enforces verified path-traversal rejection (`SafeRelPath`), depth caps, byte/file budgets, and compression-ratio limits inside `decomp-core`.
