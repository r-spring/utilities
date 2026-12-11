import type * as vscode from 'vscode';

/**
 * A FormatId is a stable string identifying a detected file format
 * (e.g. "pe", "elf", "macho", "dotnet-assembly", "java-class", "java-jar",
 * "android-apk", "dex", "wasm", "crx", "xpi", "vsix", "msi", "nsis-installer",
 * "inno-installer", "msix", "pyc", "pyo", "pyinstaller-exe", "lua-bytecode",
 * "firmware-generic", "docker-image-tar", "iso", ...).
 *
 * Handlers register themselves against formats; the dispatcher picks the
 * first matching handler that is available (its tools resolved).
 */
export type FormatId = string;

export interface FormatMatch {
  id: FormatId;
  /** Confidence 0..1. 1 = definite match (magic bytes); 0.5 = extension-based. */
  confidence: number;
  /** Optional metadata about the detected format (architecture, version, ...). */
  details?: Record<string, unknown>;
}

export interface DetectionContext {
  uri: vscode.Uri;
  /** First 64 KiB of file content (or full content if smaller). */
  head: Uint8Array;
  /** Total file size in bytes. */
  size: number;
  /** Lower-cased extension including leading dot (`.exe`). */
  extension: string;
  /** Lower-cased base filename. */
  filename: string;
}

export interface HandlerContext {
  /** Source file URI on disk. */
  uri: vscode.Uri;
  /** Detected format (winning match). */
  format: FormatMatch;
  /** Cancellation token from the wrapping `withProgress`. */
  token: vscode.CancellationToken;
  /** Streams progress increments to the VS Code progress bar. */
  progress: vscode.Progress<{ message?: string; increment?: number }>;
  /** Write the in-memory filesystem (use `writeFile` / `ingestDirectory`). */
  output: import('../fs/decompileFsProvider.js').DecompilerFsProvider;
  /** Anchor inside the memfs, e.g. `decompilator:/calc.exe-2026-05-17`. */
  anchor: vscode.Uri;
  /** Extension storage paths (toolchain cache lives in globalStorage). */
  storage: {
    globalStorage: vscode.Uri;
    workspaceStorage: vscode.Uri | undefined;
  };
}

export type HandlerResultKind = 'single' | 'tree' | 'failed';

export interface HandlerResult {
  kind: HandlerResultKind;
  /** Primary URI inside the memfs to open in the editor (single mode). */
  primaryUri?: vscode.Uri;
  /** Optional language id hint for the editor. */
  language?: string;
  /** Diagnostic message; useful when kind === 'failed'. */
  message?: string;
  /** Structured diagnostic info routed to the log channel. */
  diagnostics?: Record<string, unknown>;
}

export interface Handler {
  /** Stable identifier (`ghidra`, `ilspycmd`, `jadx`, …). */
  readonly id: string;
  /** Human-readable name shown in pickers. */
  readonly displayName: string;
  /** Formats this handler can process. */
  readonly formats: readonly FormatId[];
  /** Higher score wins when multiple handlers match a format. */
  readonly priority: number;
  /** Returns true if all required tools are available (or auto-downloadable). */
  available(): Promise<boolean>;
  /** Run the decompile. */
  run(ctx: HandlerContext): Promise<HandlerResult>;
}
