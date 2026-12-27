import type { CacheEntry, ResultCache } from '../cache.js';
import type { Logger, ProgressReporter } from '../types.js';
import { nullLogger } from '../types.js';

/**
 * Function-level access to native code (EXE, DLL, ELF, Mach-O, .so): the seam between
 * the AI tools and a long-running native decompiler session (Ghidra).
 *
 * The AI tools only see these interfaces. An adapter over the Ghidra session in
 * `src/core` implements `NativeProvider`; until one is passed in `AiContext.native`,
 * the function tools are not offered at all (they are never listed and then fail).
 */

export interface NativeFunction {
  name: string;
  /** As the decompiler shows it, e.g. "00401000" or "0x100003f20". */
  address: string;
  size?: number | undefined;
  /** The decompiler's prototype, e.g. "int main(int argc, char **argv)". */
  signature?: string | undefined;
  /** Imported, or a thunk to an import: there is no body to decompile. */
  external?: boolean | undefined;
  thunk?: boolean | undefined;
}

export interface NativeString {
  address: string;
  value: string;
  /** Number of places that refer to it, when known. */
  references?: number | undefined;
}

export interface NativeDecompiled {
  function: NativeFunction;
  /** C-like pseudo-code; empty when the function did not decompile. */
  code: string;
  warnings: string[];
  /** Set when the decompiler gave up on this function (the reason is in warnings). */
  status?: 'failed' | 'timeout' | undefined;
}

export interface Page<T> {
  total: number;
  items: T[];
}

export interface PageQuery {
  /** Case-insensitive substring of the name (functions) or the text (strings). */
  filter?: string | undefined;
  offset: number;
  limit: number;
}

export interface NativeSession {
  /** Facts about the program: architecture, compiler, image base, entry point... */
  info(): Promise<Record<string, string | number | boolean>>;
  listFunctions(q: PageQuery): Promise<Page<NativeFunction>>;
  /** `ref` is a name ("main", "FUN_00401000") or an address ("0x401000", "00401000"). */
  decompileFunction(ref: string, signal?: AbortSignal): Promise<NativeDecompiled>;
  callers(ref: string): Promise<NativeFunction[]>;
  callees(ref: string): Promise<NativeFunction[]>;
  strings(q: PageQuery): Promise<Page<NativeString>>;
  /** Present only when the session can rename (in its own project, never the file on disk). */
  rename?: ((ref: string, newName: string) => Promise<NativeFunction>) | undefined;
  /** Decompile the functions a saved result left pending, for at most `maxMs`. Returns the updated result. */
  decompileAll?: ((entry: CacheEntry, cache: ResultCache, o: { maxMs: number; signal?: AbortSignal | undefined; progress?: ProgressReporter | undefined }) => Promise<CacheEntry>) | undefined;
  close(): Promise<void>;
}

export interface NativeFile {
  path: string;
  name: string;
  sha256: string;
}

export interface NativeProvider {
  /** Shown by tool_status, e.g. "Ghidra 12.2". */
  readonly name: string;
  /** Detected format ids it opens (pe, elf, macho...). */
  readonly formats: readonly string[];
  /** Its sessions implement `rename`. */
  readonly canRename?: boolean | undefined;
  /** Whether a session can be opened now, and why not. */
  available(): Promise<{ ok: true; detail?: string | undefined } | { ok: false; reason: string }>;
  /** Analyse the file (minutes for a big one) and keep it open for questions. */
  open(file: NativeFile, opts: { signal?: AbortSignal | undefined; progress?: ProgressReporter | undefined }): Promise<NativeSession>;
}

/**
 * Open sessions by file hash: reused between calls, closed when idle and when too
 * many are open (each one is a JVM with a large heap).
 */
export class NativeSessions {
  private readonly open = new Map<string, Slot>();
  /** Order of use (a counter: two calls in the same millisecond still have an order). */
  private tick = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    readonly provider: NativeProvider,
    private readonly opts: { maxOpen?: number | undefined; idleMs?: number | undefined; logger?: Logger | undefined } = {},
  ) {}

  get size(): number {
    return this.open.size;
  }

  async get(file: NativeFile, call: { signal?: AbortSignal | undefined; progress?: ProgressReporter | undefined }): Promise<NativeSession> {
    const known = this.open.get(file.sha256);
    if (known) {
      known.order = ++this.tick;
      known.at = Date.now();
      return known.session;
    }
    await this.trim((this.opts.maxOpen ?? 2) - 1);
    const session = this.provider.open(file, call);
    const slot: Slot = { session, order: ++this.tick, at: Date.now(), file };
    this.open.set(file.sha256, slot);
    session.catch(() => {
      if (this.open.get(file.sha256) === slot) this.open.delete(file.sha256);
    });
    this.schedule();
    return session;
  }

  /** Close the least recently used sessions until at most `keep` are open. */
  private async trim(keep: number): Promise<void> {
    const byAge = [...this.open.entries()].sort((a, b) => a[1].order - b[1].order);
    while (byAge.length > Math.max(0, keep)) {
      const [sha, slot] = byAge.shift() as [string, Slot];
      this.open.delete(sha);
      await closeQuietly(slot.session, this.opts.logger ?? nullLogger);
    }
  }

  private schedule(): void {
    if (this.timer) return;
    const idle = this.opts.idleMs ?? 15 * 60 * 1000;
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const [sha, slot] of [...this.open.entries()]) {
        if (now - slot.at > idle) {
          this.open.delete(sha);
          void closeQuietly(slot.session, this.opts.logger ?? nullLogger);
        }
      }
      if (this.open.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    }, Math.min(idle, 60_000));
    this.timer.unref?.();
  }

  async closeAll(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.trim(0);
  }
}

interface Slot {
  session: Promise<NativeSession>;
  order: number;
  at: number;
  file: NativeFile;
}

async function closeQuietly(session: Promise<NativeSession>, logger: Logger): Promise<void> {
  try {
    await (await session).close();
  } catch (err) {
    logger.debug(`closing a native session failed: ${(err as Error).message}`);
  }
}
