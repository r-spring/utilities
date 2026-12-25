/**
 * Source maps (ECMA-426, "Source Map Revision 3"): just enough to rebuild the original
 * file tree from `sources` and `sourcesContent`. The `mappings` are never decoded; the
 * tree needs only the names and the embedded contents.
 *
 * Every name is turned into a plain relative path: URL schemes (`webpack://`,
 * `webpack:///./`, `ng://`, `file://`, `https://host/`...) are removed, a namespace or
 * folder prefix shared by all sources is dropped, and `..` can never climb above the
 * output folder. The archive `OutputTree` checks every path again when writing.
 */

export class SourceMapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceMapError';
  }
}

export interface MapSource {
  /** The name as written in the map, joined to `sourceRoot`. */
  raw: string;
  /** Clean relative path, "/" separated: never absolute, never containing "..". */
  path: string;
  /** The original text, or undefined when the map lists the file without its content. */
  content: string | undefined;
  /** In the map's ignore list: third-party or generated code, by the bundler's own account. */
  ignored: boolean;
}

export interface ParsedSourceMap {
  /** The generated file the map describes (its `file` field), when given. */
  file: string | undefined;
  sources: MapSource[];
  /** Index-map sections that point at another URL instead of embedding their map. */
  externalSections: string[];
}

export interface ParseLimits {
  maxSources: number;
  /** Index maps may nest; this bounds the recursion. */
  maxDepth: number;
}

const DEFAULT_LIMITS: ParseLimits = { maxSources: 1_000_000, maxDepth: 8 };

interface RawEntry {
  raw: string;
  content: string | undefined;
  ignored: boolean;
}

interface Collected {
  entries: RawEntry[];
  external: string[];
  file: string | undefined;
}

/** Parse a source map (plain or index map). Throws SourceMapError when it is not one. */
export function parseSourceMap(text: string, limits: Partial<ParseLimits> = {}): ParsedSourceMap {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  let json: unknown;
  try {
    json = JSON.parse(stripPrefix(text));
  } catch (err) {
    throw new SourceMapError(`it is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const acc: Collected = { entries: [], external: [], file: undefined };
  collect(json, 0, acc, lim);
  const paths = cleanSourcePaths(acc.entries.map((e) => e.raw));
  return {
    file: acc.file,
    sources: acc.entries.map((e, i) => ({ raw: e.raw, path: paths[i] ?? `source-${i + 1}.js`, content: e.content, ignored: e.ignored })),
    externalSections: acc.external,
  };
}

/** A BOM, and the `)]}'` line some servers put in front to stop JSON hijacking (allowed by the spec). */
function stripPrefix(text: string): string {
  let t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (t.startsWith(")]}'")) {
    const nl = t.indexOf('\n');
    t = nl >= 0 ? t.slice(nl + 1) : '';
  }
  return t;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function collect(map: unknown, depth: number, acc: Collected, lim: ParseLimits): void {
  if (!isObject(map)) throw new SourceMapError('it is not a JSON object');
  const version = map['version'];
  if (version !== 3 && version !== '3') {
    throw new SourceMapError(version === undefined ? 'it has no "version" field' : `version ${String(version)} is not supported (only version 3)`);
  }
  if (acc.file === undefined && typeof map['file'] === 'string' && map['file']) acc.file = map['file'];

  const sections = map['sections'];
  if (Array.isArray(sections)) {
    if (depth >= lim.maxDepth) throw new SourceMapError(`index map sections are nested more than ${lim.maxDepth} deep`);
    for (const s of sections) {
      if (!isObject(s)) continue;
      if (isObject(s['map'])) collect(s['map'], depth + 1, acc, lim);
      else if (typeof s['url'] === 'string') acc.external.push(s['url']);
    }
    return;
  }

  const sources = map['sources'];
  if (!Array.isArray(sources)) throw new SourceMapError('it has no "sources" list');
  if (acc.entries.length + sources.length > lim.maxSources) {
    throw new SourceMapError(`it lists more than ${lim.maxSources} sources`);
  }
  const root = typeof map['sourceRoot'] === 'string' ? map['sourceRoot'] : '';
  const contents = Array.isArray(map['sourcesContent']) ? (map['sourcesContent'] as unknown[]) : [];
  const ignore = new Set<number>();
  for (const key of ['ignoreList', 'x_google_ignoreList']) {
    const list = map[key];
    if (Array.isArray(list)) for (const n of list) if (typeof n === 'number') ignore.add(n);
  }
  sources.forEach((s, i) => {
    const name = typeof s === 'string' ? s : '';
    const content = contents[i];
    acc.entries.push({ raw: joinSourceRoot(root, name), content: typeof content === 'string' ? content : undefined, ignored: ignore.has(i) });
  });
}

const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function hasScheme(name: string): boolean {
  const m = SCHEME.exec(name);
  return m !== null && (m[1]?.length ?? 0) > 1;
}

function isAbsoluteName(name: string): boolean {
  return hasScheme(name) || name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(name);
}

/** `sourceRoot` is prepended to relative source names (spec section "Resolving sources"). */
export function joinSourceRoot(root: string, name: string): string {
  if (!root || isAbsoluteName(name)) return name;
  return root.endsWith('/') || root.endsWith('\\') ? `${root}${name}` : `${root}/${name}`;
}

/** One source name taken apart: where it came from and its path segments. */
export interface SplitName {
  kind: 'relative' | 'absolute' | 'namespaced';
  /** The part after the scheme that names a project or host (`app` in `webpack://app/./x.js`). */
  namespace: string;
  segments: string[];
  /** How many ".." segments had nothing left to climb out of and were dropped. */
  escapes: number;
}

function decodePercent(s: string): string {
  if (!s.includes('%')) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Split a source name into a namespace and safe path segments (no ".", "..", or empty ones). */
export function splitSourceName(name: string): SplitName {
  let s = name.replaceAll('\u0000', '').trim();
  let kind: SplitName['kind'] = 'relative';
  let namespace = '';
  // Query strings name loader variants (`App.vue?vue&type=script`); the file is the same.
  const q = s.indexOf('?');
  if (q >= 0) s = s.slice(0, q);

  const scheme = SCHEME.exec(s);
  if (scheme && (scheme[1]?.length ?? 0) > 1) {
    const id = (scheme[1] ?? '').toLowerCase();
    let rest = s.slice(scheme[0].length);
    const hash = rest.indexOf('#');
    if (hash >= 0) rest = rest.slice(0, hash);
    rest = decodePercent(rest);
    if (id === 'file') {
      // file:///C:/x, file:///home/x, file://server/share/x
      rest = rest.replace(/^\/\/(?=\/)/, '').replace(/^\/([a-zA-Z]:[\\/])/, '$1');
      kind = 'absolute';
      s = rest;
    } else if (id === 'data' || id === 'javascript' || id === 'blob') {
      s = '';
    } else if (rest.startsWith('//')) {
      rest = rest.slice(2);
      if (rest.startsWith('/') || rest.startsWith('\\')) {
        // No authority: webpack:///./src/x.js, ng:///AppModule/x.ts
        s = rest.slice(1);
      } else {
        const slash = rest.search(/[\\/]/);
        namespace = slash >= 0 ? rest.slice(0, slash) : rest;
        s = slash >= 0 ? rest.slice(slash + 1) : '';
        kind = 'namespaced';
      }
      // A namespace followed by an absolute path: webpack://app//home/u/x.js, webpack:///C:/x
      if (s.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(s)) kind = 'absolute';
    } else {
      // node:fs, webpack-internal:./x
      s = rest;
    }
  } else if (s.startsWith('/') || s.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(s)) {
    kind = 'absolute';
  }

  s = s.replace(/^[a-zA-Z]:(?=[\\/])/, '');
  const segments: string[] = [];
  let escapes = 0;
  for (const seg of s.split(/[\\/]+/)) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (segments.length > 0) segments.pop();
      else escapes++;
      continue;
    }
    segments.push(seg);
  }
  return { kind, namespace, segments, escapes };
}

/**
 * Clean relative paths for a whole list of source names, in the same order.
 *
 * - A scheme namespace shared by every namespaced source (`webpack://my-app/`) is dropped.
 * - The folders shared by every absolute path are dropped (`/home/dev/project/`), but
 *   never a `node_modules` folder, so third-party code stays recognisable.
 * - Names that end up empty become `source-<n>.js`; names without an extension get `.js`.
 */
export function cleanSourcePaths(names: readonly string[]): string[] {
  const split = names.map(splitSourceName);

  const namespaces = new Set(split.filter((s) => s.kind === 'namespaced').map((s) => s.namespace));
  const dropNamespace = namespaces.size === 1;

  const absolute = split.filter((s) => s.kind === 'absolute' && s.segments.length > 0);
  let common: string[] = absolute.length > 0 ? (absolute[0]?.segments.slice(0, -1) ?? []) : [];
  for (const s of absolute) {
    const dirs = s.segments.slice(0, -1);
    let n = 0;
    while (n < common.length && n < dirs.length && common[n] === dirs[n]) n++;
    common = common.slice(0, n);
  }
  const nm = common.indexOf('node_modules');
  if (nm >= 0) common = common.slice(0, nm);

  return split.map((s, i) => {
    let segs = s.segments;
    if (s.kind === 'absolute') segs = segs.slice(common.length);
    if (s.kind === 'namespaced' && !dropNamespace && s.namespace) segs = [s.namespace, ...segs];
    if (segs.length === 0) return `source-${i + 1}.js`;
    const last = segs[segs.length - 1] ?? '';
    const withExt = /\.[A-Za-z0-9]{1,12}$/.test(last) ? segs : [...segs.slice(0, -1), `${last}.js`];
    return withExt.join('/');
  });
}

/** Source names in third-party or generated folders: never the file to open first. */
export function isVendorPath(p: string): boolean {
  return /(^|\/)(node_modules|bower_components|jspm_packages|\(webpack\)|webpack|vite|@vite|__vite-browser-external|external |\.pnpm)(\/|$)/i.test(p) || /^external /.test(p);
}

/**
 * The recovered file to open first: the application's own entry point rather than a
 * library or the bundler's runtime. `paths` are relative, "/" separated.
 */
export function pickPrimarySource(paths: readonly { path: string; ignored?: boolean | undefined }[]): string | undefined {
  let best: { path: string; score: number } | undefined;
  for (const [order, p] of paths.entries()) {
    const lower = p.path.toLowerCase();
    const parts = lower.split('/');
    const base = parts[parts.length - 1] ?? '';
    const stem = base.replace(/\.[^.]+$/, '');
    const ext = base.slice(stem.length);
    let score = 0;
    if (isVendorPath(lower) || p.ignored) score -= 100;
    if (/^\.(m|c)?(j|t)sx?$|^\.(vue|svelte|coffee|elm|dart|ls)$/.test(ext)) score += 20;
    else if (/^\.(css|scss|sass|less|styl|json|html?)$/.test(ext)) score -= 10;
    if (['index', 'main', 'app', 'entry', 'bootstrap', 'start', 'server', 'cli'].includes(stem)) score += 15;
    if (parts.includes('src') || parts.includes('app') || parts.includes('lib')) score += 5;
    if (/\.(d|spec|test)\.[jt]sx?$/.test(base)) score -= 20;
    score -= parts.length * 2;
    score -= order / 100_000; // earlier wins ties
    if (!best || score > best.score) best = { path: p.path, score };
  }
  return best?.path;
}
