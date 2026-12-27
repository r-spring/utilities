import * as fs from 'node:fs/promises';
import type { CacheEntry } from '../cache.js';
import type { CandidateInfo } from '../dispatcher.js';
import type { LayerNode, LayersRecord } from '../layers.js';
import { describeRow, toolRows, type ToolRow } from '../toolchain/status.js';
import { formatBytes } from '../util/bytes.js';
import { AiError } from './access.js';
import { nativeTools } from './nativeTools.js';
import { errorOutput, output, plural, quote, type ToolOutput, type UntrustedPart } from './output.js';
import { READ_DEFAULT_LINES, READ_MAX_BYTES, READ_MAX_LINES, readSlice } from './read.js';
import { globToRegExp, resolveInside, resultId, walkTree } from './results.js';
import { bool, int, str, type JsonSchema } from './schema.js';
import { SEARCH_DEFAULT_RESULTS, SEARCH_MAX_RESULTS, SEARCH_TIMEOUT_MS, searchTree, type SearchStop } from './search.js';
import { AiService, type AiContext, type AiToolDefinition } from './service.js';

/** The AI tools: one list for VS Code (language-model tools) and the MCP server. */

const RESULT_ID: JsonSchema = {
  type: 'string',
  description: 'A result id from decompile or list_results, e.g. "3f2a9c1b7d4e8a01:java-vineflower".',
  minLength: 1,
  maxLength: 200,
};

const SOURCE_PATH: JsonSchema = {
  type: 'string',
  description: 'The file to work on: an absolute path, or a path relative to the first allowed folder (MCP) or the first workspace folder (VS Code).',
  minLength: 1,
  maxLength: 4096,
};

export const MAX_LIST = 1000;
const MAX_RESULTS_LIST = 200;
/** Lines of the layer tree shown by decompile. */
const MAX_TREE_LINES = 200;

export function createAiService(ctx: AiContext): AiService {
  return new AiService(ctx, (svc) => [...coreTools(), ...(svc.native ? nativeTools(svc.native.provider.canRename === true) : [])]);
}

export function coreTools(): AiToolDefinition[] {
  return [identifyTool, decompileTool, listResultsTool, listFilesTool, readFileTool, searchTool, toolStatusTool];
}

// ---------------------------------------------------------------------------
// identify
// ---------------------------------------------------------------------------

const identifyTool: AiToolDefinition = {
  name: 'identify',
  title: 'Identify a file',
  description:
    'Identify what a file is from its contents, not its name: format, architecture, compiler, packer or protector, .NET / Java / Python version, ' +
    'and which Decompilator handlers can open it and whether their tools are installed. Reads the file; runs no decompiler. ' +
    'Use it before decompile when unsure what a file is, or to explain why it cannot be decompiled.',
  inputSchema: {
    type: 'object',
    properties: { path: SOURCE_PATH },
    required: ['path'],
    additionalProperties: false,
  },
  confirm: 'file',
  runsPrograms: false,
  readOnly: true,
  async run(input, svc) {
    const p = str(input, 'path') ?? '';
    const real = await svc.ctx.access.resolveSource(p);
    const info = await svc.ctx.dispatcher.identify(real);
    const { report } = info;
    const handler = (c: CandidateInfo): Record<string, unknown> => ({
      id: c.handler.id,
      name: c.handler.displayName,
      forFormat: c.format.id,
      status: availabilityText(c, svc.ctx.downloads),
    });
    const data = {
      name: report.name,
      size: report.size,
      formats: report.matches.map((m) => ({ id: m.id, label: m.label, confidence: Math.round(m.confidence * 100) / 100, evidence: m.evidence, details: m.details })),
      warnings: report.warnings,
      notes: report.notes,
      handlers: info.candidates.map(handler),
      noHandlerYetFor: info.unhandled.map((m) => m.id),
      otherHandlers: info.others.map((c) => c.handler.id),
    };
    const top = report.matches[0];
    const ready = info.candidates.filter((c) => c.availability.available);
    const summary = [
      `Identified ${quote(p)} (${formatBytes(report.size)}): ${report.matches.length === 0 ? 'no known format' : plural(report.matches.length, 'possible format')}, most likely format id ${top ? quote(top.id) : 'none'}.`,
      info.candidates.length === 0
        ? 'No Decompilator handler takes this format yet.'
        : `${plural(info.candidates.length, 'handler')} would be tried by decompile, ${ready.length} of them ready to run.`,
      'Details (format labels, evidence, values read from the headers, handler status) are below.',
    ];
    return output(summary, [{ kind: 'detection report', text: JSON.stringify(data, null, 2) }], data);
  },
};

function availabilityText(c: CandidateInfo, downloads: 'ask' | 'never'): string {
  const a = c.availability;
  if (!a.available) return `unavailable: ${a.reason}`;
  const tool = a.tool ? ` (${a.tool.name}${a.tool.version ? ` ${a.tool.version}` : ''})` : '';
  if (a.downloads && a.downloads.length > 0) {
    const names = a.downloads.map((d) => `${d.name} ${d.version}`).join(', ');
    return downloads === 'never'
      ? `not installed: needs ${names}, which this server does not download (install it from VS Code with "Decompilator: Manage Tools")`
      : `ready${tool}; downloads ${names} on first use, after asking`;
  }
  return `ready${tool}`;
}

// ---------------------------------------------------------------------------
// decompile
// ---------------------------------------------------------------------------

const decompileTool: AiToolDefinition = {
  name: 'decompile',
  title: 'Decompile a file',
  description:
    'Decompile or unpack a file into readable source and save the result: Java and Android (JADX, Vineflower, CFR), .NET (ILSpy), WebAssembly (WABT), ' +
    'native programs (Ghidra, when installed), and archives (APK, JAR, CRX, VSIX, Electron ASAR, ZIP...). Returns a result id and the tree of layers ' +
    '(an installer holds an app, which holds code...); read the code with list_files, read_file and search using that id. ' +
    'A file decompiled before returns its saved result at once. Give "path" for a file on disk, or "result" and "file" for a file inside an earlier result ' +
    '(e.g. a DLL inside an unpacked installer). "deep": true also opens every file inside that is worth decompiling (slower). ' +
    'Can take minutes for large or native files.',
  inputSchema: {
    type: 'object',
    properties: {
      path: SOURCE_PATH,
      result: { ...RESULT_ID, description: 'With "file": decompile a file inside this saved result instead of a file on disk.' },
      file: { type: 'string', description: 'With "result": the file inside the result, as list_files shows it.', minLength: 1, maxLength: 4096 },
      handler: {
        type: 'string',
        description: 'Run this handler instead of the automatic choice (ids from identify, e.g. "java-cfr", "android-jadx", "native-ghidra").',
        minLength: 1,
        maxLength: 100,
      },
      deep: { type: 'boolean', description: 'Also decompile every file inside worth decompiling, layer by layer (default false: only the main content).', default: false },
      refresh: { type: 'boolean', description: 'Run again even when a saved result exists (default false).', default: false },
    },
    additionalProperties: false,
  },
  confirm: 'file',
  runsPrograms: true,
  readOnly: false,
  async run(input, svc, call) {
    const target = await svc.target(input);
    const handlerId = str(input, 'handler');
    if (handlerId && !svc.ctx.registry.get(handlerId)) {
      throw new AiError(`There is no handler ${quote(handlerId)}. Handlers: ${svc.ctx.registry.all().map((h) => h.id).join(', ')}.`);
    }
    const deep = bool(input, 'deep', false);
    const out = await svc.ctx.dispatcher.decompileLayers(target.abs, {
      mode: deep ? 'deep' : 'follow',
      handlerId,
      ignoreCache: bool(input, 'refresh', false),
      signal: call.signal,
      progress: call.progress,
    });
    if (out.status === 'cancelled') return errorOutput('Cancelled.');
    if (out.status === 'failed') {
      return errorOutput(
        `Could not decompile ${quote(target.shown)}. Why each handler did not work is below; identify shows what the file is.`,
        { message: out.message, attempts: out.attempts },
        [{ kind: 'failure details', text: out.message }],
      );
    }
    svc.grant([out.entry, ...out.entries.values()]);
    return renderLayers(target.shown, out.entry, out.layers, out.fromCache, out.entries, out.open);
  },
};

function renderLayers(
  shown: string,
  root: CacheEntry,
  layers: LayersRecord,
  fromCache: boolean,
  entries: Map<number, CacheEntry>,
  open: { entry: CacheEntry; file: string } | undefined,
): ToolOutput {
  const r = root.record;
  const okNodes = layers.nodes.filter((n) => n.result !== undefined);
  const summary = [
    `Decompiled ${quote(shown)} with ${r.handler.displayName}${fromCache ? ' (saved result, nothing was run)' : ''}.`,
    `Result id: ${resultId(root)} (${plural(r.stats.files, 'file')}, ${formatBytes(r.stats.bytes)}).`,
  ];
  if (layers.nodes.length > 1) {
    summary.push(
      `${plural(layers.nodes.length, 'layer')} in all (${okNodes.length} with output, ${layers.mode === 'deep' ? 'deep run' : 'main content only; deep: true opens the rest'}). Each layer has its own result id, listed in the tree below.`,
    );
  }
  for (const note of layers.limits) summary.push(`Limit: ${note}`);
  if (open) summary.push(`The tree below names the file to read first (result ${resultId(open.entry)}).`);
  summary.push('Next: list_files, read_file or search with a result id.');

  const lines: string[] = [];
  const walk = (id: number, indent: string): void => {
    const n = layers.nodes[id];
    if (!n || lines.length >= MAX_TREE_LINES) return;
    lines.push(`${indent}${nodeLine(n, entries.get(n.id))}`);
    for (const kid of n.children) walk(kid, `${indent}  `);
  };
  walk(0, '');
  if (lines.length >= MAX_TREE_LINES && layers.nodes.length > MAX_TREE_LINES) lines.push(`… ${layers.nodes.length - MAX_TREE_LINES} more layers not shown`);
  const parts: UntrustedPart[] = [{ kind: 'layer tree', text: lines.join('\n') }];
  if (open) parts.push({ kind: 'file to read first', text: `result ${resultId(open.entry)}, file ${open.file}` });
  const warnings = [...new Set(layers.nodes.flatMap((n) => n.warnings))];
  if (warnings.length > 0) parts.push({ kind: 'warnings', text: warnings.map((w) => `- ${w}`).join('\n') });
  if (r.related) parts.push({ kind: 'where the program is', text: `${r.related.reason} Path: ${r.related.path}` });
  if (layers.skipped.length > 0) {
    parts.push({
      kind: 'files not opened',
      text: layers.skipped.map((s) => `- ${s.count} ${s.label}${s.examples.length > 0 ? ` (e.g. ${s.examples.slice(0, 3).join(', ')})` : ''}`).join('\n'),
    });
  }
  return output(summary, parts, {
    result: resultId(root),
    fromCache,
    handler: r.handler.id,
    files: r.stats.files,
    bytes: r.stats.bytes,
    open: open ? { result: resultId(open.entry), file: open.file } : null,
    layers: layers.nodes.map((n) => ({ id: n.id, parent: n.parent, path: n.path, status: n.status, result: n.result ? resultId(n.result) : null, primary: n.primary ?? null })),
  });
}

function nodeLine(n: LayerNode, entry: CacheEntry | undefined): string {
  const bits = [`#${n.id} ${n.path}`];
  if (n.format) bits.push(n.format.label);
  if (n.handler) bits.push(n.handler.displayName);
  if (n.result) bits.push(`result ${resultId(n.result)}`);
  const stats = n.stats ?? entry?.record.stats;
  if (stats && n.result) bits.push(`${plural(stats.files, 'file')}, ${formatBytes(stats.bytes)}`);
  if (n.primary) bits.push(`main file: ${n.primary}`);
  if (n.status === 'linked' && n.linkedTo !== undefined) bits.push(`same file as #${n.linkedTo}`);
  else if (n.status !== 'ok' && n.status !== 'cached') bits.push(`${n.status}${n.reason ? `: ${n.reason.split('\n')[0] ?? ''}` : ''}`);
  if (n.deeper) bits.push('more inside (deep: true)');
  if (n.note) bits.push(n.note);
  return bits.join(' | ');
}

// ---------------------------------------------------------------------------
// list_results
// ---------------------------------------------------------------------------

const listResultsTool: AiToolDefinition = {
  name: 'list_results',
  title: 'List saved results',
  description:
    'List saved Decompilator results, most recently used first: result id, the file it was made from, handler, size. ' +
    'Use it to find a result id from an earlier session. Only results of files this session may read are shown.',
  inputSchema: {
    type: 'object',
    properties: {
      offset: { type: 'integer', description: 'Skip this many results (default 0).', minimum: 0, default: 0 },
      limit: { type: 'integer', description: `Results to return (default 50, at most ${MAX_RESULTS_LIST}).`, minimum: 1, maximum: MAX_RESULTS_LIST, default: 50 },
    },
    additionalProperties: false,
  },
  confirm: 'none',
  runsPrograms: false,
  readOnly: true,
  async run(input, svc) {
    const offset = int(input, 'offset', 0);
    const limit = int(input, 'limit', 50);
    const all: CacheEntry[] = [];
    for (const e of await svc.ctx.cache.listRoots()) if (await svc.allowed(e)) all.push(e);
    const page = all.slice(offset, offset + limit);
    const summary = [
      all.length === 0
        ? 'There are no saved results for files this session may read. Call decompile on a file first.'
        : `${plural(all.length, 'saved result')}; showing ${page.length} from offset ${offset}.${offset + page.length < all.length ? ` More: offset=${offset + page.length}.` : ''}`,
    ];
    const lines = page.map((e) => {
      const r = e.record;
      return `${resultId(e)} | ${r.handler.displayName} | ${plural(r.stats.files, 'file')}, ${formatBytes(r.stats.bytes)} | ${r.timings.finishedAt} | ${r.source.path}`;
    });
    return output(summary, lines.length > 0 ? [{ kind: 'saved results', text: lines.join('\n') }] : [], {
      total: all.length,
      results: page.map((e) => ({ id: resultId(e), source: e.record.source.path, handler: e.handlerId, files: e.record.stats.files, bytes: e.record.stats.bytes })),
    });
  },
};

// ---------------------------------------------------------------------------
// list_files
// ---------------------------------------------------------------------------

const listFilesTool: AiToolDefinition = {
  name: 'list_files',
  title: 'List files in a result',
  description:
    'List the files of a decompiled result: the folder tree up to "depth" levels, or, with "pattern", every file whose path matches a glob ' +
    '("**/*.java", "*Activity*", "res/**/strings.xml"; a pattern without "/" matches the file name in any folder). Paged with offset and limit.',
  inputSchema: {
    type: 'object',
    properties: {
      result: RESULT_ID,
      path: { type: 'string', description: 'A folder inside the result to list (default: its top).', maxLength: 4096 },
      pattern: { type: 'string', description: 'Only files whose path matches this glob; lists the whole tree below "path".', minLength: 1, maxLength: 500 },
      depth: { type: 'integer', description: 'Folder levels to show without a pattern (default 3).', minimum: 1, maximum: 50, default: 3 },
      offset: { type: 'integer', description: 'Skip this many entries (default 0).', minimum: 0, default: 0 },
      limit: { type: 'integer', description: `Entries to return (default 200, at most ${MAX_LIST}).`, minimum: 1, maximum: MAX_LIST, default: 200 },
    },
    required: ['result'],
    additionalProperties: false,
  },
  confirm: 'result',
  runsPrograms: false,
  readOnly: true,
  async run(input, svc) {
    const id = str(input, 'result') ?? '';
    const entry = await svc.openResult(id);
    const base = await resolveInside(entry.outputDir, str(input, 'path'));
    const st = await fs.stat(base.abs);
    if (!st.isDirectory()) {
      return output([`${quote(base.rel)} is a file (${formatBytes(st.size)}), not a folder. Read it with read_file.`], [], { file: base.rel, size: st.size });
    }
    const pattern = str(input, 'pattern');
    const offset = int(input, 'offset', 0);
    const limit = int(input, 'limit', 200);
    const walk = await walkTree(base.abs, {
      depth: pattern ? 1000 : int(input, 'depth', 3),
      offset,
      limit,
      match: pattern ? globToRegExp(pattern) : undefined,
      prefix: base.rel || undefined,
    });
    const where = base.rel ? `folder ${quote(base.rel)} of result ${id}` : `result ${id}`;
    const summary = [
      walk.total === 0
        ? `Nothing ${pattern ? `matches ${quote(pattern)} ` : ''}in ${where}.`
        : `${where}: ${plural(walk.total, pattern ? 'matching file' : 'entry', pattern ? 'matching files' : 'entries')}${walk.incomplete ? ' (stopped counting: the result is very large)' : ''}; showing ${walk.entries.length} from offset ${offset}.`,
    ];
    if (offset + walk.entries.length < walk.total) summary.push(`More: offset=${offset + walk.entries.length}.`);
    const lines = walk.entries.map((e) => (e.dir ? `${'folder'.padStart(9)}  ${e.path}/` : `${formatBytes(e.size).padStart(9)}  ${e.path}`));
    return output(summary, lines.length > 0 ? [{ kind: 'file list', text: lines.join('\n') }] : [], { total: walk.total, entries: walk.entries });
  },
};

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

const readFileTool: AiToolDefinition = {
  name: 'read_file',
  title: 'Read a file from a result',
  description:
    `Read a text file from a decompiled result by line range, with line numbers (default). At most ${READ_MAX_LINES} lines or ${READ_MAX_BYTES / 1024} KB per call; ` +
    'the reply says where to continue. Binary files are reported, not dumped (decompile them with result and file).',
  inputSchema: {
    type: 'object',
    properties: {
      result: RESULT_ID,
      path: { type: 'string', description: 'The file inside the result, as list_files shows it.', minLength: 1, maxLength: 4096 },
      start_line: { type: 'integer', description: 'First line to return, 1-based (default 1).', minimum: 1, default: 1 },
      max_lines: { type: 'integer', description: `Lines to return (default ${READ_DEFAULT_LINES}, at most ${READ_MAX_LINES}).`, minimum: 1, maximum: READ_MAX_LINES, default: READ_DEFAULT_LINES },
      line_numbers: { type: 'boolean', description: 'Put the line number and a tab before each line (default true).', default: true },
    },
    required: ['result', 'path'],
    additionalProperties: false,
  },
  confirm: 'result',
  runsPrograms: false,
  readOnly: true,
  async run(input, svc, call) {
    const id = str(input, 'result') ?? '';
    const entry = await svc.openResult(id);
    const inside = await resolveInside(entry.outputDir, str(input, 'path'));
    const st = await fs.stat(inside.abs);
    if (st.isDirectory()) throw new AiError(`${quote(inside.rel || '/')} is a folder. Call list_files to see what it holds.`);
    const budget = call.tokenBudget && call.tokenBudget > 0 ? Math.max(4096, Math.floor(call.tokenBudget * 3)) : READ_MAX_BYTES;
    const r = await readSlice(inside.abs, {
      startLine: int(input, 'start_line', 1),
      maxLines: int(input, 'max_lines', READ_DEFAULT_LINES),
      maxBytes: Math.min(budget, READ_MAX_BYTES),
      lineNumbers: bool(input, 'line_numbers', true),
    });
    const name = quote(inside.rel);
    if (r.kind === 'empty') return output([`${name} in result ${id} is empty.`], [], { size: 0 });
    if (r.kind === 'binary') {
      return output(
        [
          `${name} in result ${id} is a binary file (${formatBytes(r.size)}), not text.`,
          `If it is a program, library or archive, decompile it: decompile with result=${JSON.stringify(id)} and file=${name}. Its first bytes, in hex, are below.`,
        ],
        [{ kind: 'first bytes (hex)', text: r.head }],
        { binary: true, size: r.size },
      );
    }
    const total = r.totalLines !== undefined ? r.totalLines.toLocaleString('en-US') : `at least ${r.lastLine.toLocaleString('en-US')}`;
    const summary =
      r.lastLine < r.firstLine
        ? [`${name} in result ${id} has ${total} lines; start_line ${r.firstLine} is past the end.`]
        : [`${name} in result ${id}: lines ${r.firstLine}-${r.lastLine} of ${total} (${formatBytes(r.size)}).`];
    if (r.more) summary.push(`More: start_line=${r.lastLine + 1}${r.stoppedBySize ? ' (this reply reached its size limit)' : ''}.`);
    if (r.cutLines.length > 0) summary.push(`Lines cut because they are very long: ${r.cutLines.slice(0, 10).join(', ')}${r.cutLines.length > 10 ? '…' : ''}. search finds text inside them.`);
    return output(summary, r.text ? [{ kind: 'file content', text: r.text }] : [], {
      firstLine: r.firstLine,
      lastLine: r.lastLine,
      totalLines: r.totalLines ?? null,
      more: r.more,
    });
  },
};

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

const STOP_TEXT: Record<SearchStop, string> = {
  results: 'Stopped at max_results; narrow the search or raise max_results.',
  time: `Stopped after ${SEARCH_TIMEOUT_MS / 1000} seconds; narrow it with "path" or "pattern", or simplify the regular expression.`,
  files: 'Stopped: too many files; narrow it with "path" or "pattern".',
  cancelled: 'Cancelled.',
  error: 'The search stopped with an error.',
};

const searchTool: AiToolDefinition = {
  name: 'search',
  title: 'Search a result',
  description:
    'Search the text files of a decompiled result, line by line, for plain text or a JavaScript regular expression (regex: true). ' +
    'Returns file, line and column with the matching line (cut to 300 characters), and optional context lines. ' +
    `At most max_results matches (default ${SEARCH_DEFAULT_RESULTS}, at most ${SEARCH_MAX_RESULTS}) and ${SEARCH_TIMEOUT_MS / 1000} seconds per call; binary files and files over 16 MB are skipped.`,
  inputSchema: {
    type: 'object',
    properties: {
      result: RESULT_ID,
      query: { type: 'string', description: 'Text to find, or a regular expression when regex is true.', minLength: 1, maxLength: 1000 },
      regex: { type: 'boolean', description: 'Treat query as a JavaScript regular expression (default false).', default: false },
      case_sensitive: { type: 'boolean', description: 'Match case (default false).', default: false },
      path: { type: 'string', description: 'Search only this folder or file of the result.', maxLength: 4096 },
      pattern: { type: 'string', description: 'Only files whose path matches this glob, e.g. "*.java" or "smali/**".', minLength: 1, maxLength: 500 },
      max_results: { type: 'integer', description: `Matches to return (default ${SEARCH_DEFAULT_RESULTS}, at most ${SEARCH_MAX_RESULTS}).`, minimum: 1, maximum: SEARCH_MAX_RESULTS, default: SEARCH_DEFAULT_RESULTS },
      context_lines: { type: 'integer', description: 'Lines to show before and after each match (default 0, at most 5).', minimum: 0, maximum: 5, default: 0 },
    },
    required: ['result', 'query'],
    additionalProperties: false,
  },
  confirm: 'result',
  runsPrograms: false,
  readOnly: true,
  async run(input, svc, call) {
    const id = str(input, 'result') ?? '';
    const entry = await svc.openResult(id);
    const scope = await resolveInside(entry.outputDir, str(input, 'path'));
    const st = await fs.stat(scope.abs);
    let under = scope.rel;
    let include = str(input, 'pattern') ? globToRegExp(str(input, 'pattern') ?? '') : undefined;
    if (!st.isDirectory()) {
      under = scope.rel.includes('/') ? scope.rel.slice(0, scope.rel.lastIndexOf('/')) : '';
      include = new RegExp(`^${scope.rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
    }
    const query = str(input, 'query') ?? '';
    const r = await searchTree(entry.outputDir, {
      query,
      regex: bool(input, 'regex', false),
      caseSensitive: bool(input, 'case_sensitive', false),
      include,
      under: under || undefined,
      maxResults: int(input, 'max_results', SEARCH_DEFAULT_RESULTS),
      contextLines: int(input, 'context_lines', 0),
      signal: call.signal,
    });
    if (r.stopped === 'cancelled') return errorOutput('Cancelled.');
    const summary = [
      `${plural(r.matches.length, 'match', 'matches')} for ${quote(query)} in ${plural(r.filesWithMatches, 'file')} of result ${id}; ${plural(r.filesScanned, 'file')} searched.`,
    ];
    if (r.stopped) summary.push(STOP_TEXT[r.stopped] + (r.error ? ` (${r.error})` : ''));
    if (r.skippedBinary + r.skippedLarge > 0) {
      summary.push(`Skipped: ${plural(r.skippedBinary, 'binary file')}, ${plural(r.skippedLarge, 'file')} over 16 MB.`);
    }
    const lines: string[] = [];
    for (const m of r.matches) {
      m.before.forEach((t, i) => lines.push(`${m.file}-${m.line - m.before.length + i}- ${t}`));
      lines.push(`${m.file}:${m.line}:${m.column}: ${m.text}`);
      m.after.forEach((t, i) => lines.push(`${m.file}-${m.line + 1 + i}- ${t}`));
      if (m.before.length + m.after.length > 0) lines.push('--');
    }
    return output(summary, lines.length > 0 ? [{ kind: 'search matches', text: lines.join('\n') }] : [], {
      matches: r.matches,
      filesScanned: r.filesScanned,
      stopped: r.stopped ?? null,
    });
  },
};

// ---------------------------------------------------------------------------
// tool_status
// ---------------------------------------------------------------------------

const toolStatusTool: AiToolDefinition = {
  name: 'tool_status',
  title: 'Decompiler tools status',
  description:
    'List the external tools Decompilator uses (Java, JADX, Vineflower, CFR, ilspycmd, WABT, Ghidra...) and for each whether it is installed, where, and its version. ' +
    'Runs no decompiler (it may ask Java for its version). Use it when decompile says a tool is missing.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  confirm: 'none',
  runsPrograms: false,
  readOnly: true,
  async run(_input, svc) {
    const rows = await toolRows(svc.ctx.toolbox);
    const lines = rows.map((row) => `- ${row.label} (for ${row.usedFor}): ${rowStatus(row, svc.ctx.downloads)}`);
    const summary = ['Tools Decompilator uses:', ...lines];
    if (svc.ctx.native) {
      const a = await svc.ctx.native.available();
      summary.push(`- Function-level native tools (${svc.ctx.native.name}): ${a.ok ? `ready${a.detail ? ` (${a.detail})` : ''}` : `not available: ${a.reason}`}`);
    }
    summary.push(
      svc.ctx.downloads === 'never'
        ? 'This MCP server never downloads tools. A tool marked "not installed" can be installed from VS Code ("Decompilator: Manage Tools"), which uses the same tool folder, or given with a command-line option.'
        : 'Tools marked "downloads on first use" are downloaded after asking the user, checked against a pinned SHA-256.',
    );
    summary.push(`File access: ${svc.ctx.access.describe()}.`);
    if (svc.ctx.setup) summary.push(...svc.ctx.setup());
    return output(summary, [], { tools: rows.map((r) => ({ key: r.key, found: r.lookup.found, status: rowStatus(r, svc.ctx.downloads) })) });
  },
};

function rowStatus(row: ToolRow, downloads: 'ask' | 'never'): string {
  const l = row.lookup;
  if (!l.found && l.download && downloads === 'never') {
    return `not installed (${l.download.name} ${l.download.version}, ${formatBytes(l.download.size)}; install it from VS Code with "Decompilator: Manage Tools")`;
  }
  const d = describeRow(row);
  return l.found ? `${d.status} at ${l.tool.path}` : `${d.status}${l.download ? '' : ` (${l.reason})`}`;
}

