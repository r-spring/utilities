import * as path from 'node:path';
import type {
  NativeFunction as AiFunction,
  NativeDecompiled,
  NativeProvider,
  NativeSession as AiSession,
  NativeString as AiString,
  Page,
  PageQuery,
} from '../ai/native.js';
import type { Lookup, Toolbox } from '../toolchain/toolbox.js';
import type { Logger } from '../types.js';
import { GhidraProjectStore } from './ghidraProject.js';
import { GhidraSessions, NATIVE_FORMATS } from './ghidraSession.js';
import type { FunctionRef, NativeFunction, NativeSession, NativeSessions } from './session.js';

/**
 * The AI tools' `NativeProvider` (src/core/ai/native.ts) over Ghidra sessions.
 *
 * Wiring, for a host such as the MCP server:
 *
 *   const ghidra = createGhidraNativeProvider({ toolbox, resourcesDir, storageDir, logger, processTimeoutMs });
 *   createAiService({ ..., native: ghidra.provider });
 *   // on exit: await svc.dispose(); await ghidra.sessions.dispose();
 *
 * The provider only finds tools; it never downloads (the host's toolbox decides that).
 */

export interface GhidraProviderOptions {
  toolbox: Toolbox;
  /** The extension folder, which holds scripts/ghidra. */
  resourcesDir: string;
  /** Analysed projects go to `<storageDir>/ghidra-projects`. */
  storageDir: string;
  logger?: Logger | undefined;
  /** Time limit for analysing one program. */
  processTimeoutMs: () => number;
}

export function createGhidraNativeProvider(o: GhidraProviderOptions): { provider: NativeProvider; sessions: GhidraSessions } {
  const store = new GhidraProjectStore(path.join(o.storageDir, 'ghidra-projects'), { logger: o.logger });
  const sessions = new GhidraSessions({ toolbox: o.toolbox, resourcesDir: o.resourcesDir, store, logger: o.logger, processTimeoutMs: o.processTimeoutMs });
  return { provider: nativeProvider(sessions, o.toolbox), sessions };
}

/** Adapt any `NativeSessions` (session.ts) to the AI tools' provider interface. */
export function nativeProvider(sessions: NativeSessions, toolbox: Pick<Toolbox, 'lookupGhidra' | 'lookupJava' | 'ghidraJavaMin'>): NativeProvider {
  return {
    name: 'Ghidra',
    formats: [...NATIVE_FORMATS],
    canRename: true,
    async available() {
      const g: Lookup = await toolbox.lookupGhidra();
      if (!g.found) return { ok: false, reason: g.reason };
      const j = await toolbox.lookupJava(toolbox.ghidraJavaMin(g), true);
      if (!j.found) return { ok: false, reason: j.reason };
      return { ok: true, detail: `Ghidra ${g.tool.version ?? ''} (${g.tool.source}), ${j.tool.name} ${j.tool.version ?? ''}`.replace(/\s+/g, ' ').trim() };
    },
    async open(file, opts) {
      const s = await sessions.open(file.path, opts);
      if (s.info.sha256 !== file.sha256) {
        throw new Error(`"${file.name}" changed while it was being opened; open it again.`);
      }
      return aiSession(s);
    },
  };
}

function fromFunction(f: NativeFunction): AiFunction {
  return { name: f.fullName || f.name, address: f.address, size: f.size, signature: f.signature || undefined, thunk: f.thunk };
}

function fromRef(r: FunctionRef): AiFunction {
  return { name: r.fullName, address: r.address };
}

function page<T>(items: readonly T[], q: PageQuery): Page<T> {
  const offset = Math.max(0, Math.floor(q.offset));
  const limit = Math.max(0, Math.floor(q.limit));
  return { total: items.length, items: items.slice(offset, offset + limit) };
}

/** One AI session over one native session. The function list is read once and refreshed after a rename. */
export function aiSession(s: NativeSession): AiSession {
  let functions: Promise<NativeFunction[]> | undefined;
  const list = (): Promise<NativeFunction[]> => {
    functions ??= s.listFunctions().catch((err: unknown) => {
      functions = undefined;
      throw err;
    });
    return functions;
  };
  return {
    info() {
      const i = s.info;
      return Promise.resolve({
        name: i.name,
        sha256: i.sha256,
        format: i.format,
        language: i.language,
        compiler: i.compiler,
        imageBase: i.imageBase,
        entryPoints: i.entryPoints.slice(0, 20).join(', '),
        functions: i.functionCount,
        main: i.primary ?? '',
        analysedNow: i.analysedNow,
        notes: i.notes.join(' '),
        tool: `${i.tool.name} ${i.tool.version ?? ''}`.trim(),
      });
    },
    async listFunctions(q) {
      const needle = (q.filter ?? '').toLowerCase();
      const all = (await list()).filter((f) => !needle || f.fullName.toLowerCase().includes(needle));
      return page(all.map(fromFunction), q);
    },
    async decompileFunction(ref, signal): Promise<NativeDecompiled> {
      const r = await s.decompileFunction(ref, { signal });
      const warnings = r.status === 'ok' ? [] : [`${r.status}: ${r.error ?? 'no reason given'}`];
      return { function: fromFunction(r.function), code: r.code ?? `/* Not decompiled (${r.status}): ${r.error ?? ''} */`, warnings };
    },
    async callers(ref) {
      return (await s.xrefs(ref)).callers.map(fromRef);
    },
    async callees(ref) {
      return (await s.xrefs(ref)).callees.map(fromRef);
    },
    async strings(q): Promise<Page<AiString>> {
      const r = await s.strings({ contains: q.filter, offset: q.offset, limit: Math.max(1, q.limit) });
      return { total: r.total, items: r.items.map((x) => ({ address: x.address, value: x.value })) };
    },
    async rename(ref, newName) {
      const f = await s.rename(ref, newName);
      functions = undefined;
      return fromFunction(f);
    },
    close() {
      return s.close();
    },
  };
}
