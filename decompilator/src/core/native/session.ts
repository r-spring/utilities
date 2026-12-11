/**
 * The native-code session API: one analysed program, kept open, asked one question at
 * a time. Ghidra implements it (`ghidraSession.ts`); an MCP server or any other caller
 * should depend only on the types in this file.
 *
 * How to use it:
 *
 *   const sessions: NativeSessions = ...;              // one per VS Code window
 *   const s = await sessions.open('/path/the/user/chose.exe', { signal, progress });
 *   const fns = await s.listFunctions();               // at once, no decompiling
 *   const main = await s.decompileFunction('main');    // decompiled when asked
 *   const refs = await s.xrefs(main.function.address); // callers, callees, references
 *   const strs = await s.strings({ contains: 'password', limit: 50 });
 *   await s.rename('FUN_00401230', 'parse_header');    // kept in the saved project
 *   // close() is optional: the owner closes idle sessions and all of them on shutdown.
 *
 * Rules every implementation keeps:
 * - It never runs the program being analysed.
 * - It only opens files a caller passes in; callers pass only files the user chose
 *   (a right-click, a file picker, a confirmed tool call), never paths found inside a
 *   file or suggested by its contents.
 * - Talking to the analysis process goes over its stdin and stdout (no network port),
 *   and every request carries a random per-session token.
 * - Every request has a time limit; a function that cannot be decompiled in time is
 *   reported as `timeout`, never waited for forever.
 * - The analysed project is saved in the cache, keyed by the file's SHA-256, so opening
 *   the same file again skips the analysis.
 */

import type { ProgressReporter } from '../types.js';

/** Addresses are Ghidra's text form without `0x`, e.g. "00401000" or "100003f40". */
export type Address = string;

/** Where a function's name came from. */
export type NameSource =
  /** Renamed in a session (by a person or an agent). */
  | 'user'
  /** From the file: symbol table, exports, debug information (PDB, DWARF). */
  | 'imported'
  /** Found by analysis: signatures of known library code, RTTI, Go or Rust metadata. */
  | 'analysis'
  /** No name was found: Ghidra's placeholder such as FUN_00401230. */
  | 'default';

export interface NativeFunction {
  address: Address;
  /** The name without its namespace, e.g. "area". */
  name: string;
  /** The name with its namespace, e.g. "Circle::area" or "main.computeChecksum". */
  fullName: string;
  /** Namespaces from the outside in, e.g. ["Circle"]; empty for global functions. */
  namespace: string[];
  /** Bytes in the function body. */
  size: number;
  /** The prototype as Ghidra prints it, e.g. "double __thiscall area(Circle * this)". */
  signature: string;
  /** A jump to another function (import stubs, trampolines). */
  thunk: boolean;
  nameSource: NameSource;
  /** The function's file in the output folder, relative and "/" separated. */
  file: string;
}

export type DecompileStatus = 'ok' | 'failed' | 'timeout' | 'cancelled';

export interface DecompiledFunction {
  function: NativeFunction;
  status: DecompileStatus;
  /** The C code, starting with a comment naming the function. Set when `status` is ok. */
  code?: string | undefined;
  /** Why it did not decompile, in plain words. */
  error?: string | undefined;
  durationMs: number;
}

export interface FunctionRef {
  address: Address;
  fullName: string;
}

export interface Reference {
  /** The instruction or data that refers. */
  from: Address;
  /** What it refers to. */
  to: Address;
  /** "call", "jump", "read", "write", "data" or "other". */
  kind: string;
  /** The function holding `from`, when there is one. */
  fromFunction?: FunctionRef | undefined;
}

export interface CrossReferences {
  /** The function at or containing the address asked about, when there is one. */
  function?: FunctionRef | undefined;
  /** Functions that call it. */
  callers: FunctionRef[];
  /** Functions it calls. */
  callees: FunctionRef[];
  /** Every reference to the address (first 500). */
  references: Reference[];
}

export interface NativeString {
  address: Address;
  value: string;
  /** Ghidra's data type name, e.g. "string", "unicode", "TerminatedCString". */
  type: string;
}

export interface ProgramInfo {
  /** The file's SHA-256: the session's identity and its project's cache key. */
  sha256: string;
  name: string;
  /** e.g. "Portable Executable (PE)", "Executable and Linking Format (ELF)", "Mac OS X Mach-O". */
  format: string;
  /** Ghidra's language id, e.g. "x86:LE:64:default". */
  language: string;
  /** e.g. "windows", "gcc", "clang". */
  compiler: string;
  imageBase: Address;
  /** Entry points the file declares. */
  entryPoints: Address[];
  functionCount: number;
  /** main (or WinMain, DllMain), else an entry point, else the first function. */
  primary?: Address | undefined;
  /** True when this session ran the analysis; false when a saved project was reused. */
  analysedNow: boolean;
  /** What the analysis used or could not use: debug information, RTTI, Go or Rust metadata, stripped names. */
  notes: string[];
  tool: { name: string; version?: string | undefined };
}

export interface DecompileFunctionOptions {
  /** Seconds the decompiler may spend on this function. Default 60. */
  timeoutSeconds?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface StringQuery {
  /** Only strings containing this text (case-insensitive). */
  contains?: string | undefined;
  offset?: number | undefined;
  /** At most this many (default 200, at most 5000). */
  limit?: number | undefined;
}

export interface NativeSession {
  readonly info: ProgramInfo;
  /** False after close() or when the analysis process has ended. */
  readonly open: boolean;
  /** Every function in the program (not the external ones), in address order. */
  listFunctions(): Promise<NativeFunction[]>;
  /**
   * Decompile one function. `target` is an address, a name ("main") or a full name
   * ("Circle::area"); an address inside a function means that function.
   */
  decompileFunction(target: string, opts?: DecompileFunctionOptions): Promise<DecompiledFunction>;
  /** Callers, callees and references for a function or any address. */
  xrefs(target: string): Promise<CrossReferences>;
  /** Defined strings, in address order. */
  strings(query?: StringQuery): Promise<{ total: number; items: NativeString[] }>;
  /** Rename a function. The name is kept in the saved project for the next session. */
  rename(target: string, newName: string): Promise<NativeFunction>;
  /** Save and stop. Safe to call twice. */
  close(): Promise<void>;
}

export interface OpenSessionOptions {
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
}

/** The sessions of one window. Implementations close idle sessions and never leave processes behind. */
export interface NativeSessions {
  /** Open the file (analysing it the first time) or return its live session. */
  open(filePath: string, opts?: OpenSessionOptions): Promise<NativeSession>;
  /** The live session for a file's SHA-256, if any. */
  find(sha256: string): NativeSession | undefined;
  list(): NativeSession[];
  /** Close every session (window closing). */
  closeAll(): Promise<void>;
}
