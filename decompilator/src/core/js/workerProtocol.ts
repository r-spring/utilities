/**
 * The contract between the JavaScript handlers (in the extension) and the JavaScript
 * worker (`dist/jsworker.js`, its own process). Types and constants only, so the worker
 * bundle and the extension bundle can both import it.
 */

/** The webcrack version bundled into the worker (a unit test keeps it equal to package.json). */
export const WEBCRACK_VERSION = '2.16.0';

/** The worker's file, relative to the extension root. */
export const WORKER_RELATIVE_PATH = 'dist/jsworker.js';

/** Lines the worker prints on stdout to report progress: `<prefix><percent> <message>`. */
export const PROGRESS_PREFIX = '@@decompilator-progress ';

export type JsWorkerMode =
  /** Unbundle, deobfuscate and unminify; fall back to formatting when that fails. */
  | 'full'
  /** Only pretty-print (the floor). */
  | 'format';

export interface JsWorkerJob {
  /** The JavaScript file to read. */
  input: string;
  /** Write results here; it exists and is empty or holds earlier steps' output. */
  outDir: string;
  /** Where the worker writes its JsWorkerResult as JSON. */
  resultPath: string;
  mode: JsWorkerMode;
  /** Above this many bytes, `full` only formats (webcrack needs about 100 times the size in memory). */
  maxDeobfuscateBytes: number;
  /** Limits for one evaluation of an obfuscator's string decoder in the QuickJS sandbox. */
  sandbox: { timeoutMs: number; memoryBytes: number };
}

export interface JsWorkerModule {
  id: string;
  /** Relative to outDir, "/" separated. */
  path: string;
  entry?: boolean | undefined;
}

export interface JsWorkerResult {
  ok: boolean;
  /** Set when ok is false. */
  error?: string | undefined;
  /** The file to open first, relative to outDir. */
  primary?: string | undefined;
  /** What kind of bundle was split, when one was. */
  bundle?: { type: string; modules: number; named: number; entry?: string | undefined } | undefined;
  /** True when webcrack's deobfuscation ran to the end. */
  deobfuscated: boolean;
  /** How many times the QuickJS sandbox evaluated a string decoder. */
  sandboxCalls: number;
  /** How many `eval("...")` strings were turned back into code. */
  evalUnwrapped: number;
  /** What was done, in plain words, in order. */
  steps: string[];
  /** What could not be done, and why. */
  warnings: string[];
}
