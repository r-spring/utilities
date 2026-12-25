import { Worker } from 'node:worker_threads';
import { AiError } from './access.js';

/**
 * Search the text files of a result, plain text or a regular expression.
 *
 * The search runs in a worker thread with a time limit: a regular expression from a
 * model can backtrack for minutes on one long line (`(a+)+$`), and in VS Code that
 * would freeze every extension sharing the extension host. When time is up the worker
 * is terminated and the matches found so far are returned.
 */

export const SEARCH_DEFAULT_RESULTS = 50;
export const SEARCH_MAX_RESULTS = 500;
export const SEARCH_TIMEOUT_MS = 20_000;
/** Files larger than this are skipped (and counted). */
export const SEARCH_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const SEARCH_MAX_FILES = 200_000;
/** Characters of a matching line that are returned, around the match. */
export const SEARCH_LINE_CHARS = 300;

export interface SearchOptions {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  /** Only files whose "/" separated path matches. */
  include?: RegExp | undefined;
  /** Search below this folder of the result, "/" separated (results keep paths from the result's root). */
  under?: string | undefined;
  maxResults: number;
  contextLines: number;
  timeoutMs?: number | undefined;
  maxFileBytes?: number | undefined;
  maxFiles?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface SearchMatch {
  /** "/" separated, relative to the result. */
  file: string;
  /** 1-based. */
  line: number;
  /** 1-based column of the match in the full line. */
  column: number;
  text: string;
  before: string[];
  after: string[];
}

export type SearchStop = 'results' | 'time' | 'files' | 'cancelled' | 'error';

export interface SearchResult {
  matches: SearchMatch[];
  filesScanned: number;
  filesWithMatches: number;
  skippedLarge: number;
  skippedBinary: number;
  /** Why the search ended early, when it did. */
  stopped?: SearchStop | undefined;
  error?: string | undefined;
}

/** Build the RegExp the worker will use; throws an AiError for an invalid pattern. */
export function buildPattern(query: string, regex: boolean, caseSensitive: boolean): RegExp {
  if (query.length === 0) throw new AiError('The search text is empty.');
  if (query.length > 1000) throw new AiError('The search text is too long (1,000 characters at most).');
  const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return new RegExp(source, caseSensitive ? '' : 'i');
  } catch (err) {
    throw new AiError(`The regular expression is not valid: ${(err as Error).message}`);
  }
}

export function searchTree(root: string, opts: SearchOptions): Promise<SearchResult> {
  const pattern = buildPattern(opts.query, opts.regex, opts.caseSensitive);
  const data = {
    root,
    under: opts.under ?? '',
    source: pattern.source,
    flags: pattern.flags,
    include: opts.include ? opts.include.source : null,
    includeFlags: opts.include ? opts.include.flags : '',
    maxResults: Math.max(1, Math.min(opts.maxResults, SEARCH_MAX_RESULTS)),
    contextLines: Math.max(0, Math.min(opts.contextLines, 5)),
    maxFileBytes: opts.maxFileBytes ?? SEARCH_MAX_FILE_BYTES,
    maxFiles: opts.maxFiles ?? SEARCH_MAX_FILES,
    lineChars: SEARCH_LINE_CHARS,
  };
  const result: SearchResult = { matches: [], filesScanned: 0, filesWithMatches: 0, skippedLarge: 0, skippedBinary: 0 };

  return new Promise<SearchResult>((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ ...result, stopped: 'cancelled' });
      return;
    }
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: data,
      resourceLimits: { maxOldGenerationSizeMb: 512 },
      stdout: true,
      stderr: true,
    });
    // A worker stuck in a regular expression must never keep the process alive.
    worker.unref();
    let settled = false;
    const finish = (stopped?: SearchStop, error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      if (stopped !== undefined) result.stopped = stopped;
      if (error !== undefined) result.error = error;
      resolve(result);
    };
    const onAbort = (): void => finish('cancelled');
    const timer = setTimeout(() => finish('time'), opts.timeoutMs ?? SEARCH_TIMEOUT_MS);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', (m: WorkerMessage) => {
      if (m.type === 'match') {
        result.matches.push(m.match);
        return;
      }
      result.filesScanned = m.filesScanned;
      result.filesWithMatches = m.filesWithMatches;
      result.skippedLarge = m.skippedLarge;
      result.skippedBinary = m.skippedBinary;
      if (m.type === 'done') finish(m.stopped ?? undefined);
    });
    worker.on('error', (err: Error) => finish('error', err.message));
    worker.on('exit', (code) => finish(code === 0 ? undefined : 'error', code === 0 ? undefined : `the search stopped unexpectedly (exit code ${code})`));
  });
}

type WorkerMessage =
  | { type: 'match'; match: SearchMatch }
  | ({ type: 'progress' | 'done'; stopped?: SearchStop | null } & Pick<SearchResult, 'filesScanned' | 'filesWithMatches' | 'skippedLarge' | 'skippedBinary'>);

/**
 * The worker, as plain JavaScript (CommonJS, run with `eval: true`): it needs no file
 * of its own in the package and runs the same under the tests and in the bundle.
 */
const WORKER_SOURCE = String.raw`
'use strict';
const { parentPort, workerData: d } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');

const re = new RegExp(d.source, d.flags);
const include = d.include === null ? null : new RegExp(d.include, d.includeFlags);
const stats = { filesScanned: 0, filesWithMatches: 0, skippedLarge: 0, skippedBinary: 0 };
let found = 0;

function cut(line, index) {
  if (line.length <= d.lineChars) return line;
  const start = Math.max(0, Math.min(index - Math.floor(d.lineChars / 3), line.length - d.lineChars));
  const end = Math.min(line.length, start + d.lineChars);
  return (start > 0 ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '');
}

function binary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  const text = buf.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function searchFile(full, rel) {
  let st;
  try { st = fs.statSync(full); } catch { return false; }
  if (st.size > d.maxFileBytes) { stats.skippedLarge++; return false; }
  let buf;
  try { buf = fs.readFileSync(full); } catch { return false; }
  stats.filesScanned++;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    // UTF-16 text: fine.
  } else if (binary(buf)) { stats.skippedBinary++; return false; }
  const lines = decode(buf).split(/\r?\n/);
  let hit = false;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    if (!hit) { hit = true; stats.filesWithMatches++; }
    const before = [];
    const after = [];
    for (let j = Math.max(0, i - d.contextLines); j < i; j++) before.push(cut(lines[j], 0));
    for (let j = i + 1; j <= Math.min(lines.length - 1, i + d.contextLines); j++) after.push(cut(lines[j], 0));
    parentPort.postMessage({ type: 'match', match: { file: rel, line: i + 1, column: m.index + 1, text: cut(lines[i], m.index), before, after } });
    if (++found >= d.maxResults) return true;
  }
  return false;
}

function walk(dir, rel) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of list) {
    const childRel = rel ? rel + '/' + e.name : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const r = walk(full, childRel);
      if (r) return r;
    } else if (e.isFile()) {
      if (include && !include.test(childRel)) continue;
      if (stats.filesScanned + stats.skippedLarge + stats.skippedBinary >= d.maxFiles) return 'files';
      if (searchFile(full, childRel)) return 'results';
      if (stats.filesScanned % 200 === 0) parentPort.postMessage(Object.assign({ type: 'progress' }, stats));
    }
  }
  return null;
}

const start = d.under ? path.join(d.root, ...d.under.split('/')) : d.root;
const stopped = walk(start, d.under);
parentPort.postMessage(Object.assign({ type: 'done', stopped }, stats));
`;
