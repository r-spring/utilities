/**
 * Thin, zero-dependency TypeScript client for the Verified Rust `decompilator` CLI.
 *
 * Security & runtime guarantees:
 * - Uses only Node built-ins (`node:child_process`, `node:path`).
 * - Always spawns via `execFile` with `shell: false` and `windowsHide: true` (never `exec`).
 * - Supports `AbortSignal` cancellation, bounded stdout buffers, and `--max-bytes` truncation envelopes.
 * - All interfaces mirror the exact serde JSON contracts in `decomp-core`, `decomp-io`, and `decomp-cli`.
 */

import { execFile } from "node:child_process";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Shared Core Types (crates/decomp-core/src/coverage.rs)
// ---------------------------------------------------------------------------

/** Honest coverage indicator reflecting how much of the target surface was observed. */
export type Coverage = "complete" | "partial" | "unknown" | "unavailable";

/** Structured reason explaining why an analysis is partial, unknown, or unavailable. */
export interface Limitation {
  code: string;
  message: string;
  recovery?: string;
}

/** Severity level for static findings. */
export type FindingSeverity = "info" | "warning" | "high";

/** Single structured static finding backed by explicit evidence/location. */
export interface Finding {
  severity: FindingSeverity;
  code: string;
  summary: string;
  location?: string;
}

/** Rust `Result<T, String>` serde JSON representation. */
export type RustResult<T, E = string> = { Ok: T } | { Err: E };

// ---------------------------------------------------------------------------
// Format Identification (crates/decomp-core/src/detect.rs)
// ---------------------------------------------------------------------------

/** Normalized format identifier emitted by `decomp_core::detect::FormatId`. */
export type FormatId =
  | "pe"
  | "dot_net"
  | "elf"
  | "mach_o"
  | "mach_o_universal"
  | "java_class"
  | "apk"
  | "jar"
  | "wasm"
  | "zip"
  | "crx"
  | "asar"
  | "tar"
  | "gzip"
  | "xz"
  | "zstd"
  | "seven_zip"
  | "pyc"
  | "py_installer"
  | "lua"
  | "lua_jit"
  | "swf"
  | "auto_it"
  | "hermes"
  | "unity_fs"
  | "godot_pck"
  | "qt_rcc"
  | "sqlite"
  | "gguf"
  | "safetensors"
  | "pickle"
  | "bun_standalone"
  | "deno_standalone"
  | "node_sea"
  | "java_script"
  | "source_map"
  | "unknown";

/** Single ranked format hypothesis backed by byte evidence. */
export interface FormatMatch {
  id: FormatId;
  label: string;
  /** Confidence in basis points (`0..=10_000`, where `10_000` = 100.00%). */
  confidence: number;
  evidence: string[];
  details: Record<string, string>;
}

/** JSON output of `decompilator identify <path> --json`. */
export interface DetectionReport {
  schema_version: number;
  name: string;
  size: number;
  coverage: Coverage;
  matches: FormatMatch[];
  findings: Finding[];
  limitations: Limitation[];
}

/** Alias matching CLI subcommand naming (`decompilator identify --json`). */
export type IdentifyReport = DetectionReport;

// ---------------------------------------------------------------------------
// Unpack Pipeline (crates/decomp-io/src/pipeline.rs)
// ---------------------------------------------------------------------------

/** JSON output of `decompilator open <path> [--deep] [--cache-dir] [--max-depth] --json`. */
export interface OpenOutcome {
  sha256: string;
  cache_dir: string;
  index_md: string;
  architecture_md?: string;
  detection: DetectionReport;
  files_extracted: number;
  bytes_extracted: number;
  layers_opened: number;
  coverage: Coverage;
  limitations: Limitation[];
}

// ---------------------------------------------------------------------------
// External Tool Doctor (crates/decomp-io/src/tools.rs)
// ---------------------------------------------------------------------------

/** Discovery result for a single optional external static tool. */
export interface ToolCheck {
  id: string;
  name: string;
  found: boolean;
  path?: string;
  notes?: string;
}

/** JSON output of `decompilator doctor --json`. */
export interface DoctorReport {
  os: string;
  arch: string;
  tools: ToolCheck[];
}

// ---------------------------------------------------------------------------
// Pure Static Inspectors (crates/decomp-cli/src/main.rs & decomp-core)
// ---------------------------------------------------------------------------

export type InspectKind =
  | "native"
  | "model"
  | "fuses"
  | "standalone"
  | "sqlite"
  | "crx"
  | "asar"
  | "pck"
  | "js-graph";

export type NativeKind = "pe" | "elf" | "mach_o" | "mach_o_universal";

export interface HardeningInfo {
  aslr_or_pie: boolean | null;
  nx_or_dep: boolean | null;
  cfg: boolean | null;
  relro: string | null;
  signed_or_certs: boolean | null;
  fairplay_encrypted: boolean | null;
}

export interface NativeMetadata {
  kind: NativeKind;
  arch: string;
  bits: number;
  is_dotnet: boolean;
  has_debug_info: boolean;
  go_build_info: string | null;
  compiler_hints: string[];
  hardening: HardeningInfo;
  sections: string[];
  coverage: Coverage;
  findings: Finding[];
  limitations: Limitation[];
}

export type ModelKind = "gguf" | "safetensors" | "pickle";

export interface ModelReport {
  kind: ModelKind;
  version: number | null;
  tensor_count: number | null;
  metadata_count: number | null;
  pickle_globals: string[];
  coverage: Coverage;
  findings: Finding[];
  limitations: Limitation[];
}

export interface ElectronFusesReport {
  sentinel_offset: number;
  version: number;
  fuses: Record<string, boolean>;
  coverage: Coverage;
  findings: Finding[];
  limitations: Limitation[];
}

export interface StandaloneJsInfo {
  runtime: string;
  marker_offset: number;
  notes: string[];
}

export interface SqliteHeaderInfo {
  page_size: number;
  encoding: string;
  schema_format: number;
  page_count: number;
}

export interface CrxHeader {
  version: number;
  zip_offset: number;
}

export interface AsarEntry {
  path: string;
  size: number;
  offset: number | null;
  unpacked: boolean;
}

export interface AsarHeader {
  data_offset: number;
  entries: AsarEntry[];
}

export interface GodotPckEntry {
  path: string;
  offset: number;
  size: number;
}

export interface GodotPckHeader {
  format_version: number;
  engine_version: string;
  entries: GodotPckEntry[];
}

export type JsNodeKind =
  | "module"
  | "preload"
  | "context_bridge_api"
  | "ipc_channel"
  | "endpoint"
  | "child_process"
  | "native_addon"
  | "browser_window";

export interface JsGraphNode {
  kind: JsNodeKind;
  label: string;
  source_file: string;
  line: number;
}

export interface JsGraphEdge {
  from: string;
  to: string;
  relation: string;
  source_file: string;
  line: number;
}

export interface JsApplicationGraph {
  files_scanned: number;
  nodes: JsGraphNode[];
  edges: JsGraphEdge[];
  coverage: Coverage;
  limitations: Limitation[];
}

/** Envelope emitted by `decompilator inspect <kind> <file> --json` (all kinds except `js-graph`). */
export interface InspectEnvelope<K extends Exclude<InspectKind, "js-graph">, R> {
  kind: K;
  path: string;
  bytes_inspected: number;
  total_file_bytes: number;
  input_truncated: boolean;
  limitations?: Limitation[];
  report: R;
}

/** Envelope emitted by `decompilator inspect js-graph <path> --json`. */
export interface JsGraphInspectResult {
  kind: "js-graph";
  path: string;
  files_analyzed: number;
  bytes_analyzed: number;
  input_truncated: boolean;
  limitations: Limitation[];
  graph: JsApplicationGraph;
}

/** Map from `InspectKind` to its exact JSON result shape. */
export interface InspectResultMap {
  native: InspectEnvelope<"native", NativeMetadata | null>;
  model: InspectEnvelope<"model", ModelReport | null>;
  fuses: InspectEnvelope<"fuses", ElectronFusesReport | null>;
  standalone: InspectEnvelope<"standalone", StandaloneJsInfo | null>;
  sqlite: InspectEnvelope<"sqlite", RustResult<SqliteHeaderInfo>>;
  crx: InspectEnvelope<"crx", RustResult<CrxHeader>>;
  asar: InspectEnvelope<"asar", RustResult<AsarHeader>>;
  pck: InspectEnvelope<"pck", RustResult<GodotPckHeader>>;
  "js-graph": JsGraphInspectResult;
}

/** Discriminated union of all `decompilator inspect <kind> <path> --json` payloads. */
export type InspectResult = InspectResultMap[InspectKind];

// ---------------------------------------------------------------------------
// Diffing (crates/decomp-core/src/diff.rs & crates/decomp-cli/src/main.rs)
// ---------------------------------------------------------------------------

export interface SymbolEntry {
  name: string;
  address: string;
  size: number;
  body_sha256: string | null;
}

export type MatchBasis = "body_sha256" | "exact_name";

export interface MatchedSymbol {
  left: SymbolEntry;
  right: SymbolEntry;
  basis: MatchBasis;
}

export interface UnresolvedGroup {
  key: string;
  left_count: number;
  right_count: number;
  reason: string;
}

/** JSON output of `decompilator diff <left.json> <right.json> --symbols --json`. */
export interface DiffReport {
  matched: MatchedSymbol[];
  only_left: SymbolEntry[];
  only_right: SymbolEntry[];
  unresolved: UnresolvedGroup[];
  coverage: Coverage;
  limitations: Limitation[];
}

/** JSON output of `decompilator diff <left_dir> <right_dir> --json`. */
export interface TreeDiffReport {
  unchanged: number;
  modified: string[];
  added: string[];
  removed: string[];
  coverage: Coverage;
}

/** JSON output of `decompilator diff <left_file> <right_file> --json`. */
export interface FilePairDiff {
  left_path: string;
  right_path: string;
  left_bytes: number;
  right_bytes: number;
  left_sha256: string;
  right_sha256: string;
  identical_bytes: boolean;
  left_detection: DetectionReport;
  right_detection: DetectionReport;
  coverage: Coverage;
}

/** Union of all JSON payloads emitted by `decompilator diff --json`. */
export type DiffResult = DiffReport | TreeDiffReport | FilePairDiff;

// ---------------------------------------------------------------------------
// Native Ghidra Bridge Dossier (ghidra/DecompilatorBridge.java)
// ---------------------------------------------------------------------------

export interface GhidraFunctionDescriptor {
  address: string;
  name: string;
  fullName: string;
  namespace: string[];
  size: number;
  signature: string;
  thunk: boolean;
  noReturn: boolean;
  nameSource: string;
  comment: string | null;
  file: string;
}

export interface GhidraFunctionRef {
  address: string;
  fullName: string;
}

export interface GhidraInstruction {
  address: string;
  bytes: string;
  text: string;
}

export interface GhidraStringRef {
  address: string;
  value: string;
}

/** JSON output of `decompilator native --program <name> --project-dir <dir> dossier <target> --json`. */
export interface NativeDossier {
  function: GhidraFunctionDescriptor;
  status: "ok" | "timeout" | "failed" | (string & {});
  c: string | null;
  error: string | null;
  disassembly: GhidraInstruction[];
  disassemblyTruncated: boolean;
  callers: GhidraFunctionRef[];
  callees: GhidraFunctionRef[];
  strings: GhidraStringRef[];
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Output Budget Truncation Envelope (crates/decomp-cli/src/main.rs)
// ---------------------------------------------------------------------------

/** Wrapper emitted by `decompilator --json` when serialized output exceeds `--max-bytes`. */
export interface TruncatedJsonEnvelope {
  truncated: true;
  original_bytes: number;
  max_bytes: number;
  notice: string;
  preview: string;
}

/** Type guard identifying a `--max-bytes` JSON truncation wrapper. */
export function isTruncatedEnvelope(value: unknown): value is TruncatedJsonEnvelope {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    obj.truncated === true &&
    typeof obj.original_bytes === "number" &&
    typeof obj.max_bytes === "number" &&
    typeof obj.notice === "string" &&
    typeof obj.preview === "string"
  );
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type DecompilatorErrorCode =
  | "INVALID_ARGUMENT"
  | "ABORTED"
  | "SPAWN_FAILED"
  | "CLI_ERROR"
  | "INVALID_JSON"
  | "TRUNCATED";

export class DecompilatorError extends Error {
  public readonly code: DecompilatorErrorCode;
  public readonly exitCode?: number | undefined;
  public readonly stderr?: string | undefined;

  public constructor(
    code: DecompilatorErrorCode,
    message: string,
    details?: { exitCode?: number | undefined; stderr?: string | undefined; cause?: unknown },
  ) {
    super(message, details?.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "DecompilatorError";
    this.code = code;
    if (details?.exitCode !== undefined) {
      this.exitCode = details.exitCode;
    }
    if (details?.stderr !== undefined) {
      this.stderr = details.stderr;
    }
  }
}

/** Thrown when `decompilator --json` truncated stdout under `--max-bytes`. */
export class DecompilatorTruncatedError extends DecompilatorError {
  public readonly envelope: TruncatedJsonEnvelope;

  public constructor(envelope: TruncatedJsonEnvelope) {
    super(
      "TRUNCATED",
      `${envelope.notice} (${envelope.original_bytes} bytes > --max-bytes ${envelope.max_bytes})`,
    );
    this.name = "DecompilatorTruncatedError";
    this.envelope = envelope;
  }
}

// ---------------------------------------------------------------------------
// Client Configuration & Call Options
// ---------------------------------------------------------------------------

export interface DecompilatorClientOptions {
  /** Path to the `decompilator` binary (defaults to `"decompilator"` on `PATH`). */
  binaryPath?: string;
  /** Default process timeout in milliseconds (default: `120_000`). */
  timeoutMs?: number;
  /** Maximum stdout/stderr capture buffer in bytes (default: `16 * 1024 * 1024`). */
  maxBufferBytes?: number;
  /** Optional default `--max-bytes` JSON budget passed to the CLI (CLI defaults to 32768). */
  maxBytes?: number;
  /** Optional working directory for the spawned binary. */
  cwd?: string;
}

export interface CallOptions {
  /** Cancellation token forwarded directly to `child_process.execFile`. */
  signal?: AbortSignal;
  /** Per-call process timeout override in milliseconds. */
  timeoutMs?: number;
  /** Per-call `--max-bytes` budget override passed to the CLI. */
  maxBytes?: number;
}

export interface OpenCallOptions extends CallOptions {
  /** Recursively unpack nested archive/container layers (`--deep`). */
  deep?: boolean;
  /** Optional SHA-256 cache root directory override (`--cache-dir`). */
  cacheDir?: string;
  /** Maximum recursive layer depth `0..=255` (`--max-depth`). */
  maxDepth?: number;
}

export interface DiffCallOptions extends CallOptions {
  /** Interpret both inputs as JSON arrays of `SymbolEntry` (`--symbols`). */
  symbols?: boolean;
}

export interface NativeDossierOptions extends CallOptions {
  /** Program name inside the Ghidra project (`--program`, required). */
  program: string;
  /** Path to the analysed Ghidra project directory containing `.gpr`/`.rep` (`--project-dir`, required). */
  projectDir: string;
  /** Optional Ghidra install root override (`--ghidra-home`). */
  ghidraHome?: string;
  /** Optional Java executable override (`--java`). */
  java?: string;
  /** Optional directory containing `DecompilatorBridge.java` (`--scripts-dir`). */
  scriptsDir?: string;
  /** Optional Ghidra decompiler timeout in seconds (`--timeout-secs`, CLI default: 60). */
  timeoutSecs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Client Implementation
// ---------------------------------------------------------------------------

/** Thin, shell-free wrapper around the native `decompilator` CLI. */
export class DecompilatorRsClient {
  private readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly maxBytes: number | undefined;
  private readonly cwd: string | undefined;

  public constructor(options: DecompilatorClientOptions = {}) {
    const rawBin = options.binaryPath?.trim() || "decompilator";
    this.binaryPath = hasPathSeparator(rawBin) ? path.resolve(rawBin) : rawBin;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.maxBytes = options.maxBytes;
    this.cwd = options.cwd ? path.resolve(options.cwd) : undefined;
  }

  /** Classifies a file's format, magic headers, and honest detection coverage. */
  public identify(filePath: string, opts?: CallOptions): Promise<IdentifyReport> {
    const resolved = resolveNonEmptyPath(filePath, "filePath");
    return this.runJson<IdentifyReport>(["identify", "--", resolved], opts);
  }

  /** Safely unpacks a target into the SHA-256 cache and returns index/architecture paths. */
  public open(filePath: string, opts: OpenCallOptions = {}): Promise<OpenOutcome> {
    const resolved = resolveNonEmptyPath(filePath, "filePath");
    const args: string[] = ["open"];
    if (opts.deep) {
      args.push("--deep");
    }
    if (opts.cacheDir !== undefined) {
      args.push("--cache-dir", resolveNonEmptyPath(opts.cacheDir, "cacheDir"));
    }
    if (opts.maxDepth !== undefined) {
      assertIntegerInRange(opts.maxDepth, 0, 255, "maxDepth");
      args.push("--max-depth", String(opts.maxDepth));
    }
    args.push("--", resolved);
    return this.runJson<OpenOutcome>(args, opts);
  }

  /** Runs a pure static `decomp-core` inspector (bounded to 64 MiB). */
  public inspect<K extends InspectKind>(
    kind: K,
    filePath: string,
    opts?: CallOptions,
  ): Promise<InspectResultMap[K]> {
    const resolved = resolveNonEmptyPath(filePath, "filePath");
    return this.runJson<InspectResultMap[K]>(["inspect", kind, "--", resolved], opts);
  }

  /** Compares two directories, two files, or two JSON `SymbolEntry` arrays (`--symbols`). */
  public diff(
    left: string,
    right: string,
    opts: DiffCallOptions & { symbols: true },
  ): Promise<DiffReport>;
  public diff(left: string, right: string, opts?: DiffCallOptions): Promise<DiffResult>;
  public diff(left: string, right: string, opts: DiffCallOptions = {}): Promise<DiffResult> {
    const resolvedLeft = resolveNonEmptyPath(left, "left");
    const resolvedRight = resolveNonEmptyPath(right, "right");
    const args: string[] = ["diff"];
    if (opts.symbols) {
      args.push("--symbols");
    }
    args.push("--", resolvedLeft, resolvedRight);
    return this.runJson<DiffResult>(args, opts);
  }

  /** Queries a composite function dossier (C + asm + callers/callees + strings) via Ghidra. */
  public nativeDossier(opts: NativeDossierOptions, target: string): Promise<NativeDossier> {
    const program = opts.program.trim();
    if (!program) {
      return Promise.reject(new DecompilatorError("INVALID_ARGUMENT", "program must not be empty"));
    }
    const cleanTarget = target.trim();
    if (!cleanTarget) {
      return Promise.reject(new DecompilatorError("INVALID_ARGUMENT", "target must not be empty"));
    }
    const projectDir = resolveNonEmptyPath(opts.projectDir, "projectDir");

    const args: string[] = ["native", "--program", program, "--project-dir", projectDir];
    if (opts.ghidraHome !== undefined) {
      args.push("--ghidra-home", resolveNonEmptyPath(opts.ghidraHome, "ghidraHome"));
    }
    if (opts.java !== undefined) {
      args.push("--java", resolveNonEmptyPath(opts.java, "java"));
    }
    if (opts.scriptsDir !== undefined) {
      args.push("--scripts-dir", resolveNonEmptyPath(opts.scriptsDir, "scriptsDir"));
    }
    if (opts.timeoutSecs !== undefined) {
      assertIntegerInRange(opts.timeoutSecs, 1, 0xffff_ffff, "timeoutSecs");
      args.push("--timeout-secs", String(opts.timeoutSecs));
    }
    args.push("dossier", "--", cleanTarget);
    return this.runJson<NativeDossier>(args, opts);
  }

  /** Checks availability of optional external static tools (Ghidra, Java, JADX, etc.). */
  public doctor(opts?: CallOptions): Promise<DoctorReport> {
    return this.runJson<DoctorReport>(["doctor"], opts);
  }

  /**
   * Executes a CLI command with `--json` and returns either the parsed payload or a
   * `TruncatedJsonEnvelope` without throwing on `--max-bytes` truncation.
   */
  public async runRawJson<T>(
    subcommandArgs: readonly string[],
    opts: CallOptions = {},
  ): Promise<T | TruncatedJsonEnvelope> {
    const globalArgs: string[] = ["--json"];
    const effectiveMaxBytes = opts.maxBytes ?? this.maxBytes;
    if (effectiveMaxBytes !== undefined) {
      assertIntegerInRange(effectiveMaxBytes, 1, Number.MAX_SAFE_INTEGER, "maxBytes");
      globalArgs.push("--max-bytes", String(effectiveMaxBytes));
    }

    const stdout = await this.execRaw([...globalArgs, ...subcommandArgs], opts);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch (err) {
      throw new DecompilatorError("INVALID_JSON", "decompilator returned invalid JSON on stdout", {
        cause: err,
      });
    }
    return parsed as T | TruncatedJsonEnvelope;
  }

  private async runJson<T>(
    subcommandArgs: readonly string[],
    opts: CallOptions = {},
  ): Promise<T> {
    const parsed = await this.runRawJson<T>(subcommandArgs, opts);
    if (isTruncatedEnvelope(parsed)) {
      throw new DecompilatorTruncatedError(parsed);
    }
    return parsed;
  }

  private execRaw(args: readonly string[], opts: CallOptions): Promise<string> {
    if (opts.signal?.aborted) {
      return Promise.reject(
        new DecompilatorError("ABORTED", "decompilator invocation was aborted", {
          cause: opts.signal.reason,
        }),
      );
    }

    const timeout = opts.timeoutMs ?? this.timeoutMs;
    const maxBuffer = this.maxBufferBytes;
    const execOptions: {
      shell: false;
      windowsHide: true;
      encoding: "utf8";
      timeout: number;
      maxBuffer: number;
      cwd?: string;
      signal?: AbortSignal;
    } = {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      timeout,
      maxBuffer,
    };
    if (this.cwd !== undefined) {
      execOptions.cwd = this.cwd;
    }
    if (opts.signal !== undefined) {
      execOptions.signal = opts.signal;
    }

    return new Promise<string>((resolve, reject) => {
      execFile(
        this.binaryPath,
        [...args],
        execOptions,
        (error, stdout, stderr) => {
          if (!error) {
            resolve(stdout);
            return;
          }

          const nodeErr = error as NodeJS.ErrnoException & { code?: string | number };
          if (opts.signal?.aborted || nodeErr.name === "AbortError" || nodeErr.code === "ABORT_ERR") {
            reject(
              new DecompilatorError("ABORTED", "decompilator invocation was aborted", {
                stderr: stderr || undefined,
                cause: error,
              }),
            );
            return;
          }

          if (typeof nodeErr.code === "string") {
            reject(
              new DecompilatorError(
                "SPAWN_FAILED",
                `failed to launch ${this.binaryPath} (${nodeErr.code}): ${nodeErr.message}`,
                { stderr: stderr || undefined, cause: error },
              ),
            );
            return;
          }

          const exitCode = typeof nodeErr.code === "number" ? nodeErr.code : undefined;
          const cleanStderr = stderr.trim();
          reject(
            new DecompilatorError(
              "CLI_ERROR",
              cleanStderr || `decompilator exited with status ${exitCode ?? "unknown"}`,
              { exitCode, stderr: cleanStderr || undefined, cause: error },
            ),
          );
        },
      );
    });
  }
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function resolveNonEmptyPath(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new DecompilatorError("INVALID_ARGUMENT", `${field} must not be empty`);
  }
  return path.resolve(trimmed);
}

function assertIntegerInRange(value: number, min: number, max: number, field: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new DecompilatorError(
      "INVALID_ARGUMENT",
      `${field} must be an integer between ${min} and ${max}`,
    );
  }
}
