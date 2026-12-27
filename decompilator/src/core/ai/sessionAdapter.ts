import { type Fillable, decompileAllFunctions } from '../native/fill.js';
import { type ProgressReporter, UserError } from '../types.js';
import type { NativeDecompiled, NativeFunction, NativeProvider, NativeSession, Page, PageQuery } from './native.js';

/**
 * The AI tools' NativeProvider over the native-code session API that the Ghidra work
 * defines (src/core/native/session.ts: `NativeSessions.open(path)` returns a kept-open
 * `NativeSession`). The types below are the parts of that API used here, written out
 * so this adapter compiles and is tested on its own; that API's objects fit them as
 * they are. Wiring is one line where the host builds its AiContext:
 *
 *   native: sessionProvider(nativeSessions, { formats: ghidraHandler.formats })
 *
 * The session owner keeps each program open, closes idle ones and reuses its saved
 * analysis; this adapter asks it for the live session on every call and never closes
 * one itself, so the tools and the editor share a session.
 */

export interface ApiFunction {
  address: string;
  name: string;
  /** With its namespace, e.g. "Circle::area". */
  fullName: string;
  size: number;
  signature: string;
  thunk: boolean;
}

export interface ApiFunctionRef {
  address: string;
  fullName: string;
}

export interface ApiDecompiled {
  function: ApiFunction;
  status: 'ok' | 'failed' | 'timeout' | 'cancelled';
  code?: string | undefined;
  error?: string | undefined;
}

export interface ApiProgramInfo {
  name: string;
  format: string;
  language: string;
  compiler: string;
  imageBase: string;
  entryPoints: string[];
  functionCount: number;
  primary?: string | undefined;
  notes: string[];
  tool: { name: string; version?: string | undefined };
}

export interface ApiSession extends Partial<Fillable> {
  readonly info: ApiProgramInfo;
  listFunctions(): Promise<ApiFunction[]>;
  decompileFunction(target: string, opts?: { signal?: AbortSignal | undefined }): Promise<ApiDecompiled>;
  xrefs(target: string): Promise<{ callers: ApiFunctionRef[]; callees: ApiFunctionRef[] }>;
  strings(query?: { contains?: string | undefined; offset?: number | undefined; limit?: number | undefined }): Promise<{ total: number; items: { address: string; value: string }[] }>;
  rename(target: string, newName: string): Promise<ApiFunction>;
}

export interface ApiSessions {
  open(filePath: string, opts?: { signal?: AbortSignal | undefined; progress?: ProgressReporter | undefined }): Promise<ApiSession>;
}

export interface SessionProviderOptions {
  /** Shown by tool_status; default "Ghidra". */
  name?: string | undefined;
  /** Detected format ids the sessions open (the Ghidra handler's formats). */
  formats: readonly string[];
  /** Whether a session can be opened now; default: always, and open() explains a failure. */
  available?: (() => Promise<{ ok: true; detail?: string | undefined } | { ok: false; reason: string }>) | undefined;
}

function canFill(s: ApiSession): s is ApiSession & Fillable {
  return s.fill !== undefined && s.fillSave !== undefined && s.keep !== undefined;
}

function fromApi(f: ApiFunction): NativeFunction {
  return { name: f.fullName || f.name, address: f.address, size: f.size, signature: f.signature, thunk: f.thunk };
}

function fromRef(r: ApiFunctionRef): NativeFunction {
  return { name: r.fullName, address: r.address };
}

function page<T>(all: readonly T[], q: PageQuery, text: (x: T) => string): Page<T> {
  const needle = q.filter?.toLowerCase();
  const hits = needle ? all.filter((x) => text(x).toLowerCase().includes(needle)) : all;
  return { total: hits.length, items: hits.slice(q.offset, q.offset + q.limit) };
}

export function sessionProvider(sessions: ApiSessions, o: SessionProviderOptions): NativeProvider {
  const name = o.name ?? 'Ghidra';
  return {
    name,
    formats: o.formats,
    canRename: true,
    available: o.available ?? (() => Promise.resolve({ ok: true as const })),
    async open(file, opts): Promise<NativeSession> {
      // The first open analyses the program (or loads its saved analysis).
      await sessions.open(file.path, { signal: opts.signal, progress: opts.progress });
      const live = (signal?: AbortSignal): Promise<ApiSession> => sessions.open(file.path, { signal });
      return {
        async info() {
          const i = (await live()).info;
          return {
            name: i.name,
            format: i.format,
            language: i.language,
            compiler: i.compiler,
            imageBase: i.imageBase,
            entryPoints: i.entryPoints.join(', '),
            functions: i.functionCount,
            ...(i.primary ? { primary: i.primary } : {}),
            notes: i.notes.join(' '),
            tool: `${i.tool.name}${i.tool.version ? ` ${i.tool.version}` : ''}`,
          };
        },
        async listFunctions(q) {
          const all = (await (await live()).listFunctions()).map(fromApi);
          return page(all, q, (f) => f.name);
        },
        async decompileFunction(ref, signal): Promise<NativeDecompiled> {
          const d = await (await live(signal)).decompileFunction(ref, { signal });
          if (d.status === 'cancelled') throw Object.assign(new Error('Cancelled.'), { name: 'AbortError' });
          const fn = fromApi(d.function);
          if (d.status !== 'ok') return { function: fn, code: '', warnings: [d.error ?? d.status], status: d.status };
          return { function: fn, code: d.code ?? '', warnings: [] };
        },
        async callers(ref) {
          return (await (await live()).xrefs(ref)).callers.map(fromRef);
        },
        async callees(ref) {
          return (await (await live()).xrefs(ref)).callees.map(fromRef);
        },
        async strings(q) {
          const r = await (await live()).strings({ contains: q.filter, offset: q.offset, limit: q.limit });
          return { total: r.total, items: r.items.map((s) => ({ address: s.address, value: s.value })) };
        },
        async rename(ref, newName) {
          return fromApi(await (await live()).rename(ref, newName));
        },
        async decompileAll(entry, cache, o) {
          const s = await live(o.signal);
          if (!canFill(s)) throw new UserError('This session cannot decompile all functions at once.');
          return decompileAllFunctions(s, cache, entry, o);
        },
        // The session owner closes sessions (idle, window closing); the editor may still use this one.
        close: () => Promise.resolve(),
      };
    },
  };
}
