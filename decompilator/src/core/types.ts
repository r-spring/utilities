/**
 * Core types. Nothing under `src/core` may import `vscode`: core runs under plain
 * Node in tests and CI, and will be reused by a CLI and an MCP server.
 */

export interface Logger {
  trace(message: string): void;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export const nullLogger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export interface ProgressUpdate {
  message?: string | undefined;
  /** Percentage points to add to the progress bar (0..100 in total). */
  increment?: number | undefined;
}

export interface ProgressReporter {
  report(update: ProgressUpdate): void;
}

export const nullProgress: ProgressReporter = { report() {} };

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/** A stable id for a detected format, e.g. `pe`, `dotnet-assembly`, `android-apk`. */
export type FormatId = string;

export type DetailValue = string | number | boolean | readonly string[];

export interface FormatMatch {
  id: FormatId;
  /** Human-readable name, e.g. "Windows executable (x64, console)". */
  label: string;
  /** 0..1. Parsed headers score 0.9 and above; a file extension alone scores 0.3. */
  confidence: number;
  /** Structured facts: architecture, version, packer, offsets... */
  details: Record<string, DetailValue>;
  /** Why it matched, in plain words. */
  evidence: string;
}

export interface DetectionReport {
  /** Absolute path of the file that was inspected (or a display name in tests). */
  path: string;
  name: string;
  /** Lower-case extension including the dot, or "". */
  extension: string;
  size: number;
  /** Most likely first. Never contains the same id twice. */
  matches: FormatMatch[];
  /** Facts that change what decompiling can achieve: packers, protectors, encryption. */
  warnings: string[];
  /** Other useful facts, such as data appended after a program. */
  notes: string[];
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export interface ToolInfo {
  name: string;
  version?: string | undefined;
  path?: string | undefined;
}

export type Availability =
  | {
      available: true;
      tool?: ToolInfo | undefined;
      /** Tools that will be downloaded (after asking) on first use. */
      downloads?: import('./toolchain/manager.js').DownloadInfo[] | undefined;
    }
  | { available: false; reason: string };

/** An external program a handler starts. Used for the "confirm before running" prompt. */
export interface ExternalTool {
  /** Stable id, stored when the user picks "Always allow". */
  id: string;
  name: string;
}

export interface InputFile {
  /** Absolute path on disk. */
  path: string;
  name: string;
  size: number;
  sha256: string;
}

/** What a handler needs from its host, apart from the file itself. */
export interface HandlerEnvironment {
  readonly logger: Logger;
  readonly toolbox: import('./toolchain/toolbox.js').Toolbox;
  /** Folder that holds `scripts/` (the extension root). */
  readonly resourcesDir: string;
  /** Hard limit for one external process. */
  readonly processTimeoutMs: number;
  /**
   * The window's native-code sessions (Ghidra kept running per program, analysed
   * projects saved by SHA-256). Without it, Ghidra runs once per decompile and keeps
   * nothing. Implements `NativeSessions` from `src/core/native/session.ts`.
   */
  readonly nativeSessions?: import('./native/ghidraSession.js').GhidraSessions | undefined;
  /**
   * Native programs of at least this size first get a quick look; the host then runs the
   * full analysis (`finishQuickLook`). Only for hosts that stay open for it.
   */
  readonly quickLookBytes?: number | undefined;
}

/** What is left of a layered run's limits, so archive handlers can stop early. */
export interface RunBudget {
  /** Bytes the handler may still write. */
  bytes: number;
  /** Files the handler may still write. */
  files: number;
}

export interface HandlerContext {
  input: InputFile;
  /** The format this handler was chosen for. */
  format: FormatMatch;
  report: DetectionReport;
  /** An empty directory. Everything the user should see goes here. */
  outDir: string;
  /** Scratch space, deleted after the run. */
  tempDir: string;
  signal: AbortSignal;
  progress: ProgressReporter;
  env: HandlerEnvironment;
  /** The user asked to redo the work ("Decompile Again"): do not reuse saved analysis. */
  fresh?: boolean | undefined;
  /** A quick look is welcome when the full analysis would take long (see `quickLookBytes`). */
  quickLook?: boolean | undefined;
  /** Set in a layered run: the remaining limits for this run as a whole. */
  budget?: RunBudget | undefined;
}

/** A file in a handler's output that is worth decompiling in turn. */
export interface ChildHint {
  /** Relative to `outDir`, "/" separated. */
  path: string;
  /**
   * What the input really is underneath (the unpacked program, the app inside the
   * installer, the script a bundle runs). "Decompile" follows main files too, so obvious
   * one-step chains finish in one go; other files wait for "Decompile Deeply".
   */
  main?: boolean | undefined;
  /** Shown in the results tree, e.g. "the program's entry script". */
  note?: string | undefined;
}

/** Which of a handler's output files the layered pipeline should look at next. */
export interface ChildRequest {
  /** Files the handler picked out. */
  files?: ChildHint[] | undefined;
  /**
   * Look through the output for anything worth decompiling (an archive's contents).
   * `true` scans everything; a list scans only those folders (relative, "/" separated).
   */
  scan?: boolean | readonly string[] | undefined;
}

/** How much of a native program's code is decompiled. */
export interface NativeCounts {
  total: number;
  decompiled: number;
  failed: number;
  /** Decompiled when their file is opened, or by "Decompile All Functions". */
  pending: number;
  /** Made from a quick look: the full analysis is still to come. */
  quick: boolean;
}

/** Another file on disk that the user probably wants next. */
export interface RelatedFile {
  path: string;
  name: string;
  size: number;
  /** One or two sentences for the user: what this file is to the one just decompiled. */
  reason: string;
}

export type HandlerOutcome =
  | {
      ok: true;
      /** Path of the file to open first, relative to `outDir`, with `/` separators. */
      primary?: string | undefined;
      /** VS Code language id hint for the primary file. */
      language?: string | undefined;
      warnings?: string[] | undefined;
      tool?: ToolInfo | undefined;
      /** Output files worth decompiling in turn (layered runs). */
      children?: ChildRequest | undefined;
      /** Where the program really is, when this file only starts it. */
      related?: RelatedFile | undefined;
      native?: NativeCounts | undefined;
    }
  | { ok: false; message: string; tool?: ToolInfo | undefined };

export interface Handler {
  /** Stable id; also the cache folder name. Lower-case letters, digits and dashes. */
  readonly id: string;
  readonly displayName: string;
  readonly formats: readonly FormatId[];
  /** Higher wins when several handlers take a format. */
  readonly priority: number;
  /** Per-format override of `priority`. */
  readonly formatPriority?: Readonly<Record<FormatId, number>> | undefined;
  /** Set when the handler starts an external program. */
  readonly externalTool?: ExternalTool | undefined;
  /**
   * Set for native-code decompilers (Ghidra). Layered runs do not hand them files found
   * inside other files unless "decompilator.deep.decompileNativeCode" is on: each takes
   * minutes, and most native files in a package are runtimes and libraries.
   */
  readonly nativeCode?: boolean | undefined;
  /** Must be honest: only `available: true` when `run` has what it needs. */
  available(env: HandlerEnvironment): Promise<Availability>;
  run(ctx: HandlerContext): Promise<HandlerOutcome>;
}

/** One handler the dispatcher considered, and what happened. */
export interface Attempt {
  handlerId: string;
  handlerName: string;
  formatId: FormatId;
  outcome: 'ok' | 'cached' | 'unavailable' | 'declined' | 'skipped' | 'failed';
  reason?: string | undefined;
  durationMs?: number | undefined;
}

/** An error whose message is written for the user and can be shown as is. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
