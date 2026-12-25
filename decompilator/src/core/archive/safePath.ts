import * as path from 'node:path';

/**
 * Turning archive entry names into paths that are safe on every OS.
 *
 * Rules (applied on all platforms so output looks the same everywhere):
 * - backslashes count as separators;
 * - drive letters, UNC prefixes and leading slashes are removed (the path becomes relative);
 * - "." and empty segments are dropped;
 * - any ".." segment rejects the entry;
 * - characters Windows forbids (< > : " | ? * and control characters) become "_";
 * - trailing dots and spaces become "_" (Windows would silently strip them);
 * - Windows device names (CON, NUL, COM1, LPT1, ...) get a "_" prefix;
 * - a segment longer than 255 bytes rejects the entry.
 */

export type SanitizedPath = { ok: true; path: string; changed: boolean } | { ok: false; reason: string };

const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const FORBIDDEN = new Set(['<', '>', ':', '"', '|', '?', '*']);

function cleanSegment(seg: string): string {
  let s = '';
  for (const ch of seg) {
    const code = ch.charCodeAt(0);
    s += code < 0x20 || code === 0x7f || FORBIDDEN.has(ch) ? '_' : ch;
  }
  // Trailing dots and spaces.
  let end = s.length;
  while (end > 0 && (s[end - 1] === '.' || s[end - 1] === ' ')) end--;
  if (end < s.length) s = s.slice(0, end) + '_'.repeat(s.length - end);
  if (RESERVED.test(s)) s = `_${s}`;
  return s;
}

export function sanitizeEntryPath(name: string): SanitizedPath {
  if (name.includes('\u0000')) return { ok: false, reason: 'the name contains a NUL character' };
  let p = name.replace(/\\/g, '/');
  let changed = p !== name;
  const stripped = p.replace(/^(?:[a-zA-Z]:)?\/*/, '');
  if (stripped !== p) {
    p = stripped;
    changed = true;
  }
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') return { ok: false, reason: 'the name contains ".." and would point outside the output folder' };
    const clean = cleanSegment(seg);
    if (Buffer.byteLength(clean, 'utf8') > 255) return { ok: false, reason: 'a part of the name is longer than 255 bytes' };
    if (clean !== seg) changed = true;
    out.push(clean);
  }
  if (out.length === 0) return { ok: false, reason: 'the name is empty after cleaning' };
  return { ok: true, path: out.join('/'), changed };
}

/** Resolve `relative` (with "/" separators) under `root`; throws if the result escapes `root`. */
export function resolveInside(root: string, relative: string): string {
  const abs = path.resolve(root, ...relative.split('/'));
  const rel = path.relative(root, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside the output folder: ${relative}`);
  }
  return abs;
}

/** Make a file name safe as a single ASCII path segment (for names we put on command lines). */
export function safeAsciiName(name: string, fallback = 'file'): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[.]+/, '_').slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}
