import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { PassThrough, type Transform } from 'node:stream';
import { openFileSource } from '../detect/source.js';
import { entryDataOffset, readZipDirectory, ZipEntryCountError, ZipFormatError, type ZipEntry } from './zipReader.js';
import { DEFAULT_LIMITS, LimitError, LimitTracker, type ExtractLimits } from './limits.js';
import { OutputTree, type Target } from './outputTree.js';
import { Crc32Stream } from './crc32.js';
import { errorMessage } from '../types.js';

export interface ExtractOptions {
  limits?: Partial<ExtractLimits> | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((done: number, total: number) => void) | undefined;
  /** Rename or drop entries before they are checked: return undefined to skip one. */
  mapName?: ((name: string) => string | undefined) | undefined;
  /** Keep the executable bit of entries made on Unix (POSIX only): they become 0o755. */
  keepExecutable?: boolean | undefined;
}

export interface ExtractResult {
  files: number;
  directories: number;
  bytes: number;
  skipped: number;
  warnings: string[];
  /** Relative paths of the files written, "/" separated (first 50,000). */
  written: string[];
}

const METHODS: Record<number, string> = {
  1: 'Shrink',
  6: 'Implode',
  9: 'Deflate64',
  12: 'bzip2',
  14: 'LZMA',
  93: 'Zstandard',
  95: 'xz',
  98: 'PPMd',
  99: 'AES encryption',
};

const MAX_WARNINGS = 200;

/**
 * Unpack a ZIP archive (or a file with a ZIP appended, such as a CRX or a
 * self-extracting EXE) into `outDir`, streaming each entry to disk.
 */
export async function extractZip(file: string, outDir: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const limits: ExtractLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const tracker = new LimitTracker(limits);
  const src = await openFileSource(file);
  const result: ExtractResult = { files: 0, directories: 0, bytes: 0, skipped: 0, warnings: [], written: [] };
  const warn = (text: string): void => {
    if (result.warnings.length < MAX_WARNINGS) result.warnings.push(text);
    else if (result.warnings.length === MAX_WARNINGS) result.warnings.push('More warnings were left out.');
  };
  try {
    const dir = await readZipDirectory(src, { maxEntries: limits.maxEntries }).catch((err: unknown) => {
      throw err instanceof ZipEntryCountError ? new LimitError(err.message) : err;
    });
    if (!dir) throw new ZipFormatError('This is not a ZIP archive: no end-of-central-directory record was found.');

    let declared = 0;
    let largest: { name: string; size: number } | undefined;
    for (const e of dir.entries) {
      declared += e.uncompressedSize;
      if (!largest || e.uncompressedSize > largest.size) largest = { name: e.name, size: e.uncompressedSize };
    }
    tracker.checkDeclared(declared, dir.entries.length, largest);

    await fsp.mkdir(outDir, { recursive: true });
    const tree = new OutputTree(outDir);
    const total = dir.entries.length;
    let done = 0;
    const keepExec = opts.keepExecutable === true && process.platform !== 'win32';
    for (const original of dir.entries) {
      if (opts.signal?.aborted) throw abortError();
      tracker.countEntry();
      done++;
      if (done % 200 === 0) opts.onProgress?.(done, total);
      const mapped = opts.mapName ? opts.mapName(original.name) : original.name;
      if (mapped === undefined || mapped.replace(/[/\\]+$/, '') === '') continue;
      const entry: ZipEntry = mapped === original.name ? original : { ...original, name: mapped };

      if (entry.isDirectory) {
        const t = await tree.directory(entry.name).catch((err: unknown) => ({ ok: false as const, reason: errorMessage(err) }));
        if (t.ok) result.directories++;
        else if (t.reason !== 'the name is empty after cleaning') {
          result.skipped++;
          warn(`Skipped folder "${entry.name}": ${t.reason}.`);
        }
        continue;
      }
      if (entry.encrypted) {
        result.skipped++;
        warn(`Skipped "${entry.name}": it is encrypted.`);
        continue;
      }
      if (entry.isSymlink) {
        result.skipped++;
        warn(`Skipped "${entry.name}": it is a symbolic link, which is never created when unpacking.`);
        continue;
      }
      if (entry.method !== 0 && entry.method !== 8) {
        result.skipped++;
        warn(`Skipped "${entry.name}": compression method ${METHODS[entry.method] ?? entry.method} is not supported.`);
        continue;
      }
      let target: Target;
      try {
        target = await tree.file(entry.name);
      } catch (err) {
        result.skipped++;
        warn(`Skipped "${entry.name}": ${errorMessage(err)}.`);
        continue;
      }
      if (!target.ok) {
        result.skipped++;
        warn(`Skipped "${entry.name}": ${target.reason}.`);
        continue;
      }
      try {
        const crc = await writeEntry(file, src, entry, target.abs, tracker, opts.signal);
        if (crc !== entry.crc32) warn(`"${target.rel}" failed its CRC check; the archive may be damaged.`);
      } catch (err) {
        if (err instanceof LimitError || opts.signal?.aborted) throw err;
        if (err instanceof Error && err.name === 'AbortError') throw err;
        result.skipped++;
        warn(`Could not unpack "${entry.name}": ${errorMessage(err)}.`);
        await fsp.rm(target.abs, { force: true }).catch(() => undefined);
        continue;
      }
      if (keepExec && (entry.unixMode & 0o111) !== 0) await fsp.chmod(target.abs, 0o755);
      result.files++;
      if (result.written.length < 50_000) result.written.push(target.rel);
    }
    if (tree.renamed > 0) warn(`${tree.renamed} name(s) were changed to be safe on this system (reserved or forbidden characters).`);
    result.bytes = tracker.totalBytes;
    opts.onProgress?.(total, total);
    return result;
  } finally {
    await src.close();
  }
}

async function writeEntry(
  file: string,
  src: Awaited<ReturnType<typeof openFileSource>>,
  entry: ZipEntry,
  dest: string,
  tracker: LimitTracker,
  signal: AbortSignal | undefined,
): Promise<number> {
  const start = await entryDataOffset(src, entry);
  const crc = new Crc32Stream();
  if (entry.compressedSize === 0) {
    await fsp.writeFile(dest, new Uint8Array(0), { flag: 'wx' });
    return 0;
  }
  if (start + entry.compressedSize > src.size) {
    throw new ZipFormatError('the entry runs past the end of the file');
  }
  const input = fs.createReadStream(file, { start, end: start + entry.compressedSize - 1 });
  const decoder: Transform = entry.method === 8 ? zlib.createInflateRaw() : new PassThrough();
  const meter = tracker.meter(entry.name, entry.compressedSize, entry.uncompressedSize);
  const output = fs.createWriteStream(dest, { flags: 'wx' });
  await pipeline(input, decoder, meter, crc, output, signal ? { signal } : {});
  return crc.value;
}

function abortError(): Error {
  const err = new Error('cancelled');
  err.name = 'AbortError';
  return err;
}

/** Read one small entry (such as META-INF/MANIFEST.MF) into memory. Returns undefined if absent. */
export async function readZipEntry(file: string, name: string, maxBytes = 1024 * 1024): Promise<Uint8Array | undefined> {
  const src = await openFileSource(file);
  try {
    const dir = await readZipDirectory(src);
    const entry = dir?.entries.find((e) => e.name === name);
    if (!entry || entry.encrypted || entry.uncompressedSize > maxBytes || (entry.method !== 0 && entry.method !== 8)) {
      return undefined;
    }
    const start = await entryDataOffset(src, entry);
    const raw = await src.read(start, entry.compressedSize);
    if (entry.method === 0) return raw;
    return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
  } catch {
    return undefined;
  } finally {
    await src.close();
  }
}
