import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { detectFile } from '../detect/index.js';
import { AiError } from './access.js';
import type { NativeFunction, NativeSession } from './native.js';
import { errorOutput, output, plural, quote } from './output.js';
import { int, str, type JsonSchema, type ToolInput } from './schema.js';
import type { AiCall, AiService, AiToolDefinition } from './service.js';

/**
 * Function-level tools for native programs, over a kept-open decompiler session
 * (see native.ts). Listed only when the host passes a NativeProvider.
 */

const TARGET: Record<string, JsonSchema> = {
  path: {
    type: 'string',
    description: 'The native program or library (EXE, DLL, ELF, Mach-O, .so): an absolute path, or relative to the first allowed or workspace folder.',
    minLength: 1,
    maxLength: 4096,
  },
  result: { type: 'string', description: 'With "file": a saved result holding the program (e.g. an unpacked APK or installer).', minLength: 1, maxLength: 200 },
  file: { type: 'string', description: 'With "result": the program inside the result, as list_files shows it.', minLength: 1, maxLength: 4096 },
};

const FUNCTION_REF: JsonSchema = {
  type: 'string',
  description: 'A function name ("main", "FUN_00401000") or address ("0x401000"), as list_functions shows it.',
  minLength: 1,
  maxLength: 512,
};

const PAGE = {
  filter: { type: 'string', description: 'Only entries whose name (or text) contains this, ignoring case.', minLength: 1, maxLength: 200 },
  offset: { type: 'integer', description: 'Skip this many entries (default 0).', minimum: 0, default: 0 },
  limit: { type: 'integer', description: 'Entries to return (default 200, at most 1000).', minimum: 1, maximum: 1000, default: 200 },
} satisfies Record<string, JsonSchema>;

const SESSION_NOTE = 'The first call on a file analyses it, which can take minutes; later calls on the same file are quick.';

/** Open (or reuse) the session for the file a call names. */
async function session(input: ToolInput, svc: AiService, call: AiCall): Promise<{ session: NativeSession; shown: string; sha256: string }> {
  const sessions = svc.native;
  if (!sessions) throw new AiError('Function-level tools are not available here.');
  const ready = await sessions.provider.available();
  if (!ready.ok) throw new AiError(`${sessions.provider.name} cannot run: ${ready.reason}`);
  const target = await svc.target(input);
  const report = await detectFile(target.abs);
  if (!report.matches.some((m) => sessions.provider.formats.includes(m.id))) {
    const what = report.matches[0]?.id ?? 'unknown';
    throw new AiError(`${quote(target.shown)} is not a native program ${sessions.provider.name} opens (detected format id ${quote(what)}). Use decompile for it.`);
  }
  const st = await fs.stat(target.abs);
  const { sha256 } = await svc.ctx.cache.hashFile(target.abs, st, call.signal);
  const s = await sessions.get({ path: target.abs, name: path.basename(target.abs), sha256 }, { signal: call.signal, progress: call.progress });
  return { session: s, shown: target.shown, sha256 };
}

function fnLine(f: NativeFunction): string {
  const flags = [f.external ? 'external' : '', f.thunk ? 'thunk' : ''].filter(Boolean).join(', ');
  return [f.address, f.size !== undefined ? String(f.size) : '-', f.name, f.signature ?? '', flags ? `[${flags}]` : ''].filter((x) => x !== '').join(' | ');
}

const listFunctions: AiToolDefinition = {
  name: 'list_functions',
  title: 'List functions of a native program',
  description: `List the functions of a native program (address, size in bytes, name, signature), paged and optionally filtered by name. ${SESSION_NOTE}`,
  inputSchema: { type: 'object', properties: { ...TARGET, ...PAGE }, additionalProperties: false },
  confirm: 'file',
  runsPrograms: true,
  readOnly: true,
  async run(input, svc, call) {
    const { session: s, shown } = await session(input, svc, call);
    const offset = int(input, 'offset', 0);
    const page = await s.listFunctions({ filter: str(input, 'filter'), offset, limit: int(input, 'limit', 200) });
    const summary = [`${quote(shown)}: ${plural(page.total, 'function')}${str(input, 'filter') ? ` matching ${quote(str(input, 'filter') ?? '')}` : ''}; showing ${page.items.length} from offset ${offset}.`];
    if (offset + page.items.length < page.total) summary.push(`More: offset=${offset + page.items.length}.`);
    summary.push('Columns: address | size | name | signature | flags. Use decompile_function with a name or address.');
    return output(summary, page.items.length > 0 ? [{ kind: 'function list', text: page.items.map(fnLine).join('\n') }] : [], { total: page.total, functions: page.items });
  },
};

const decompileFunction: AiToolDefinition = {
  name: 'decompile_function',
  title: 'Decompile one native function',
  description: `Decompile one function of a native program to C-like pseudo-code. ${SESSION_NOTE}`,
  inputSchema: { type: 'object', properties: { ...TARGET, function: FUNCTION_REF }, required: ['function'], additionalProperties: false },
  confirm: 'file',
  runsPrograms: true,
  readOnly: true,
  async run(input, svc, call) {
    const { session: s, shown } = await session(input, svc, call);
    const ref = str(input, 'function') ?? '';
    const d = await s.decompileFunction(ref, call.signal);
    if (d.status) {
      const why = d.status === 'timeout' ? 'ran out of time' : 'failed';
      const parts = [{ kind: 'function', text: fnLine(d.function) }, { kind: 'decompiler message', text: d.warnings.join('\n') || d.status }];
      return errorOutput(`Decompiling function ${quote(ref)} of ${quote(shown)} ${why}. The decompiler's message is below; list_functions, function_xrefs and list_strings still work.`, { function: d.function, status: d.status }, parts);
    }
    const parts = [{ kind: 'function', text: fnLine(d.function) }, { kind: 'pseudo-code', text: d.code }];
    if (d.warnings.length > 0) parts.push({ kind: 'decompiler warnings', text: d.warnings.join('\n') });
    return output([`Decompiled function ${quote(ref)} of ${quote(shown)}. Its name, address and signature are below with the code.`], parts, { function: d.function, code: d.code });
  },
};

const decompileAll: AiToolDefinition = {
  name: 'decompile_all_functions',
  title: 'Decompile all functions of a native program',
  description:
    'Decompile the functions that decompile left pending, several at a time, so that search and read_file cover the whole program. Works for up to "seconds", then says how many are left: call it again to go on. The program must have a saved result (run decompile first).',
  inputSchema: {
    type: 'object',
    properties: { ...TARGET, seconds: { type: 'integer', description: 'How long to work in this call (default 120, at most 3600).', minimum: 10, maximum: 3600, default: 120 } },
    additionalProperties: false,
  },
  confirm: 'file',
  runsPrograms: true,
  readOnly: true,
  async run(input, svc, call) {
    const { session: s, shown, sha256 } = await session(input, svc, call);
    const entry = await svc.ctx.cache.get(sha256, 'native-ghidra');
    if (!entry) throw new AiError(`${quote(shown)} has no saved result yet: run decompile on it first.`);
    if (!s.decompileAll) throw new AiError('This analysis session cannot decompile all functions at once.');
    const { record } = await s.decompileAll(entry, svc.ctx.cache, { maxMs: int(input, 'seconds', 120) * 1000, signal: call.signal, progress: call.progress });
    const n = record.native ?? { total: 0, decompiled: 0, failed: 0, pending: 0, quick: false };
    const summary = [`${quote(shown)}: ${n.decompiled} of ${plural(n.total, 'function')} decompiled, ${n.failed} failed, ${n.pending} left.`];
    summary.push(n.pending > 0 ? 'Call decompile_all_functions again to go on.' : 'Everything is decompiled: use search on the result.');
    if (n.pending === 0 && n.failed > 0) summary.push('Functions that timed out are tried again, up to 10 minutes each, when this is called again with enough seconds.');
    if (n.quick) summary.push('This result is a quick look; the full analysis will replace it.');
    return output(summary, [], { ...n });
  },
};

const xrefs: AiToolDefinition = {
  name: 'function_xrefs',
  title: 'Callers and callees of a native function',
  description: `List the functions that call a function (callers) and the functions it calls (callees). ${SESSION_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      ...TARGET,
      function: FUNCTION_REF,
      direction: { type: 'string', enum: ['callers', 'callees', 'both'], description: 'Which references to list (default both).', default: 'both' },
    },
    required: ['function'],
    additionalProperties: false,
  },
  confirm: 'file',
  runsPrograms: true,
  readOnly: true,
  async run(input, svc, call) {
    const { session: s, shown } = await session(input, svc, call);
    const ref = str(input, 'function') ?? '';
    const dir = str(input, 'direction') ?? 'both';
    const callers = dir === 'callees' ? undefined : await s.callers(ref);
    const callees = dir === 'callers' ? undefined : await s.callees(ref);
    const parts = [];
    if (callers) parts.push({ kind: 'callers', text: callers.length > 0 ? callers.map(fnLine).join('\n') : '(none)' });
    if (callees) parts.push({ kind: 'callees', text: callees.length > 0 ? callees.map(fnLine).join('\n') : '(none)' });
    const counts = [callers ? plural(callers.length, 'caller') : '', callees ? plural(callees.length, 'callee') : ''].filter(Boolean).join(', ');
    return output([`Function ${quote(ref)} of ${quote(shown)}: ${counts}.`], parts, { callers: callers ?? null, callees: callees ?? null });
  },
};

const strings: AiToolDefinition = {
  name: 'list_strings',
  title: 'List strings of a native program',
  description: `List the strings defined in a native program (address, references, text), paged and optionally filtered. ${SESSION_NOTE}`,
  inputSchema: { type: 'object', properties: { ...TARGET, ...PAGE }, additionalProperties: false },
  confirm: 'file',
  runsPrograms: true,
  readOnly: true,
  async run(input, svc, call) {
    const { session: s, shown } = await session(input, svc, call);
    const offset = int(input, 'offset', 0);
    const page = await s.strings({ filter: str(input, 'filter'), offset, limit: int(input, 'limit', 200) });
    const summary = [`${quote(shown)}: ${plural(page.total, 'string')}; showing ${page.items.length} from offset ${offset}.`];
    if (offset + page.items.length < page.total) summary.push(`More: offset=${offset + page.items.length}.`);
    const lines = page.items.map((x) => `${x.address} | ${x.references ?? '-'} | ${JSON.stringify(x.value)}`);
    return output(summary, lines.length > 0 ? [{ kind: 'strings (address | references | text)', text: lines.join('\n') }] : [], { total: page.total, strings: page.items });
  },
};

const NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$:.@<>~]*$/;

const rename: AiToolDefinition = {
  name: 'rename_function',
  title: 'Rename a native function',
  description:
    "Give a function a meaningful name in the analysis session (the file on disk is never changed). Later list_functions, decompile_function and xrefs show the new name.",
  inputSchema: {
    type: 'object',
    properties: {
      ...TARGET,
      function: FUNCTION_REF,
      new_name: { type: 'string', description: 'The new name: letters, digits, _ $ : . @ < > ~, not starting with a digit.', minLength: 1, maxLength: 200 },
    },
    required: ['function', 'new_name'],
    additionalProperties: false,
  },
  confirm: 'file',
  runsPrograms: true,
  readOnly: false,
  async run(input, svc, call) {
    const newName = str(input, 'new_name') ?? '';
    if (!NAME_RE.test(newName)) throw new AiError(`${quote(newName)} is not a valid function name: use letters, digits and _ $ : . @ < > ~, not starting with a digit.`);
    const { session: s, shown } = await session(input, svc, call);
    if (!s.rename) throw new AiError('This analysis session cannot rename functions.');
    const ref = str(input, 'function') ?? '';
    const f = await s.rename(ref, newName);
    return output([`Renamed ${quote(ref)} to ${quote(newName)} in the analysis of ${quote(shown)}.`], [{ kind: 'function', text: fnLine(f) }], { function: f });
  },
};

export function nativeTools(canRename = false): AiToolDefinition[] {
  return [listFunctions, decompileFunction, decompileAll, xrefs, strings, ...(canRename ? [rename] : [])];
}
