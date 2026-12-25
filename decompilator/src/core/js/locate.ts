import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBytes } from '../util/bytes.js';

/**
 * Finding the source maps that belong to a JavaScript file:
 *
 * 1. the `//# sourceMappingURL=` comment at the end: an inline `data:` URL, or a file
 *    next to the script (a relative path, at most a few folders up);
 * 2. failing that, the conventional `<file>.map` next to it;
 * 3. inline maps embedded further inside the file, as webpack's `eval-source-map` puts
 *    one at the end of every module's `eval("...")` string.
 *
 * Nothing is downloaded: a map on a web server is named in a note instead. A referenced
 * file outside the script's folder tree, or one that does not end in `.map` or `.json`,
 * is not read, because the comment comes from the file being inspected.
 */

export interface FoundMap {
  /** Where it came from, for messages: "inline", "app.js.map", "embedded #3"... */
  origin: string;
  how: 'inline' | 'file' | 'conventional' | 'embedded';
  text: string;
}

export interface LocateResult {
  maps: FoundMap[];
  /** What was looked for and not used, in plain words. */
  notes: string[];
  /** The URL the trailing comment names, as written (data URLs shortened). */
  reference: string | undefined;
}

export interface LocateOptions {
  /** Largest map file read from disk. */
  maxMapBytes?: number | undefined;
  /** How many folders above the script a referenced map may be. */
  maxParentLevels?: number | undefined;
  /** At most this many embedded maps are decoded. */
  maxEmbedded?: number | undefined;
}

const DEFAULTS = { maxMapBytes: 512 * 1024 * 1024, maxParentLevels: 3, maxEmbedded: 100_000 };

/** The URL of the trailing `sourceMappingURL` comment: the last one that starts a line. */
export function findSourceMappingUrl(code: string): { url: string; index: number } | undefined {
  let from = code.length;
  for (let guard = 0; guard < 64 && from > 0; guard++) {
    const at = code.lastIndexOf('sourceMappingURL=', from);
    if (at < 0) return undefined;
    from = at - 1;
    // "//# " or "//@ " or "/*# " directly before, and only whitespace between it and the line start.
    const before = code.slice(Math.max(0, at - 8), at);
    const marker = /(\/\/|\/\*)\s*[#@]\s*$/.exec(before);
    if (!marker) continue;
    const markerStart = at - (before.length - marker.index);
    const lineStart = code.lastIndexOf('\n', markerStart - 1) + 1;
    if (code.slice(lineStart, markerStart).trim() !== '') continue;
    const rest = code.slice(at + 'sourceMappingURL='.length);
    const url = /^[^\s*]+/.exec(rest)?.[0];
    if (!url) continue;
    return { url, index: at };
  }
  return undefined;
}

/** Decode a `data:` URL's payload as UTF-8 text. */
export function decodeDataUrl(url: string): string {
  const comma = url.indexOf(',');
  if (!url.startsWith('data:') || comma < 0) throw new Error('not a data: URL');
  const meta = url.slice(5, comma).toLowerCase();
  const data = url.slice(comma + 1);
  if (meta.split(';').includes('base64')) return Buffer.from(data, 'base64').toString('utf8');
  try {
    return decodeURIComponent(data);
  } catch {
    return data;
  }
}

const EMBEDDED = /sourceMappingURL=data:application\/json(?:;charset=[\w-]+)?;base64,([A-Za-z0-9+/]+={0,2})/g;

/** Inline base64 maps anywhere in the text except at `skipIndex` (the trailing one). */
export function findEmbeddedMaps(code: string, skipIndex: number | undefined, max: number): string[] {
  const out: string[] = [];
  EMBEDDED.lastIndex = 0;
  for (let m = EMBEDDED.exec(code); m; m = EMBEDDED.exec(code)) {
    if (m.index === skipIndex) continue;
    if (out.length >= max) break;
    out.push(Buffer.from(m[1] ?? '', 'base64').toString('utf8'));
  }
  return out;
}

function shorten(url: string): string {
  if (url.startsWith('data:')) return `${url.slice(0, Math.max(0, url.indexOf(',') + 1)) || 'data:'}… (inline)`;
  return url.length > 200 ? `${url.slice(0, 200)}…` : url;
}

/** Resolve a map reference to a file, or say why it is not read. */
export function resolveMapReference(
  jsPath: string,
  url: string,
  maxParentLevels: number,
): { ok: true; file: string } | { ok: false; reason: string } {
  let target: string;
  if (/^file:/i.test(url)) {
    try {
      target = fileURLToPath(url);
    } catch {
      return { ok: false, reason: `"${shorten(url)}" is not a usable file URL` };
    }
  } else {
    let rel = url.replace(/[?#].*$/, '');
    try {
      rel = decodeURIComponent(rel);
    } catch {
      // keep it as written
    }
    if (rel.includes('\u0000')) return { ok: false, reason: 'the reference contains a NUL character' };
    // A leading "/" is relative to a web server's root, not this disk: use the name only.
    target = rel.startsWith('/') && !rel.startsWith('//') ? path.join(path.dirname(jsPath), path.basename(rel)) : path.resolve(path.dirname(jsPath), rel);
  }
  const base = path.dirname(jsPath);
  const relToBase = path.relative(base, target);
  const ups = relToBase.split(/[\\/]/).filter((s) => s === '..').length;
  if (path.isAbsolute(relToBase) || ups > maxParentLevels || (ups > 0 && !relToBase.split(/[\\/]/).slice(0, ups).every((s) => s === '..'))) {
    return { ok: false, reason: `"${shorten(url)}" points outside the script's folder, so it was not read` };
  }
  if (!/\.(map|json)$/i.test(target)) return { ok: false, reason: `"${shorten(url)}" does not end in .map or .json, so it was not read` };
  return { ok: true, file: target };
}

async function readLimited(file: string, max: number): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  let size: number;
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return { ok: false, reason: 'it is not a file' };
    size = st.size;
  } catch {
    return { ok: false, reason: 'it does not exist' };
  }
  if (size > max) return { ok: false, reason: `it is ${formatBytes(size)}, more than the ${formatBytes(max)} limit` };
  return { ok: true, text: await fs.readFile(file, 'utf8') };
}

export async function locateSourceMaps(jsPath: string, code: string, options: LocateOptions = {}): Promise<LocateResult> {
  const opts = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) } as typeof DEFAULTS;
  const maps: FoundMap[] = [];
  const notes: string[] = [];
  const ref = findSourceMappingUrl(code);
  let trailingInline: number | undefined;
  let haveFileMap = false;

  if (ref) {
    if (ref.url.startsWith('data:')) {
      trailingInline = ref.index;
      try {
        maps.push({ origin: 'inline', how: 'inline', text: decodeDataUrl(ref.url) });
      } catch (err) {
        notes.push(`The inline source map could not be decoded: ${err instanceof Error ? err.message : String(err)}.`);
      }
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref.url) && !/^file:/i.test(ref.url)) {
      const name = path.posix.basename(ref.url.replace(/[?#].*$/, ''));
      notes.push(
        `The source map is on a server (${shorten(ref.url)}). Decompilator does not download it; save it next to the file${name ? ` as "${name}"` : ''} and run Decompile Again.`,
      );
      if (name && /\.(map|json)$/i.test(name)) {
        const local = await readLimited(path.join(path.dirname(jsPath), name), opts.maxMapBytes);
        if (local.ok) {
          maps.push({ origin: name, how: 'file', text: local.text });
          haveFileMap = true;
          notes.pop();
        }
      }
    } else {
      const resolved = resolveMapReference(jsPath, ref.url, opts.maxParentLevels);
      if (!resolved.ok) {
        notes.push(`The source map reference ${resolved.reason}.`);
      } else {
        const r = await readLimited(resolved.file, opts.maxMapBytes);
        const shown = path.relative(path.dirname(jsPath), resolved.file).split(path.sep).join('/');
        if (r.ok) {
          maps.push({ origin: shown, how: 'file', text: r.text });
          haveFileMap = true;
        } else {
          notes.push(`The file names its source map "${shown}", but ${r.reason}.`);
        }
      }
    }
  }

  if (!haveFileMap && trailingInline === undefined) {
    const conventional = `${jsPath}.map`;
    const r = await readLimited(conventional, opts.maxMapBytes);
    if (r.ok) maps.push({ origin: path.basename(conventional), how: 'conventional', text: r.text });
  }

  const embedded = findEmbeddedMaps(code, trailingInline, opts.maxEmbedded);
  embedded.forEach((text, i) => maps.push({ origin: `embedded #${i + 1}`, how: 'embedded', text }));
  if (embedded.length >= opts.maxEmbedded) notes.push(`Only the first ${opts.maxEmbedded} embedded source maps were read.`);

  return { maps, notes, reference: ref ? shorten(ref.url) : undefined };
}
