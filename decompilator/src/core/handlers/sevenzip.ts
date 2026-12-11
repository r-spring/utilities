import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome } from '../types.js';
import { describeRunFailure, lastMeaningfulLines, runProcess, type RunResult } from '../process/run.js';
import type { Lookup } from '../toolchain/toolbox.js';
import { formatBytes } from '../util/bytes.js';
import { availabilityOf, findFirst, languageFor, lineSplitter, stageInput, toolInfo } from './common.js';
import { listOutput, mainFiles, outputName, removeLinks, unpackBudget, watchOutput } from './unpackers.js';

/** Formats 7-Zip unpacks. MSI is here too, below lessmsi, which keeps the real file names. */
export const SEVEN_ZIP_FORMATS: readonly string[] = [
  '7z',
  'rar',
  'gzip',
  'bzip2',
  'xz',
  'zstd',
  'tar',
  'cab',
  'iso9660',
  'deb',
  'rpm',
  'cpio',
  'ar',
  'squashfs',
  'nsis-installer',
  'msi',
];

/** Never a real password: 7-Zip then fails on encrypted data instead of waiting for input. */
const NO_PASSWORD = '-pdecompilator-has-no-password';

/** Compressors that hold one file: the output is named after the input. */
const SINGLE_FILE = new Set(['gzip', 'bzip2', 'xz', 'zstd']);

/**
 * Archives, installers and disk images with 7-Zip (LGPL, run as its own process).
 *
 * - Lists the archive first: refuses one that would unpack past the limits, and says
 *   plainly when it is password-protected.
 * - Unpacks with a watchdog on the output size (headers can lie), into the result folder.
 * - Removes symbolic links, then names the files a layered run should follow.
 */
export class SevenZipHandler implements Handler {
  readonly id = 'sevenzip';
  readonly displayName = '7-Zip (archives and installers)';
  readonly formats = SEVEN_ZIP_FORMATS;
  readonly priority = 50;
  readonly formatPriority = { msi: 40 };
  readonly externalTool = { id: '7zip', name: '7-Zip' };

  private lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    return Promise.all([env.toolbox.lookupProgram('7zip')]);
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const lookups = await this.lookups(env);
    const l = lookups[0];
    return availabilityOf(lookups, l?.found ? toolInfo(l.tool, '7-Zip') : { name: '7-Zip', version: l && !l.found ? l.download?.version : undefined });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const [sevenZip] = await ctx.env.toolbox.ensure(await this.lookups(ctx.env), {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `unpack "${ctx.input.name}" with 7-Zip`,
    });
    if (!sevenZip) return { ok: false, message: '7-Zip could not be set up.' };
    const tool = toolInfo(sevenZip, '7-Zip');
    const { logger, processTimeoutMs } = ctx.env;
    const formatId = ctx.format.id;
    const staged = await stageInput(ctx, stagedExtension(formatId, ctx.input.name));
    const budget = unpackBudget(ctx);

    // 1. List: sizes, count, encryption.
    ctx.progress.report({ message: '7-Zip: reading the table of contents…' });
    const listing = await runProcess(sevenZip.path, {
      args: ['l', '-slt', '-sccUTF-8', NO_PASSWORD, staged],
      cwd: ctx.tempDir,
      timeoutMs: Math.min(processTimeoutMs, 10 * 60 * 1000),
      signal: ctx.signal,
      maxCapture: 64 * 1024 * 1024,
      logger,
    });
    if (listing.cancelled) return { ok: false, message: 'Cancelled.', tool };
    const info = parseListing(listing.stdout);
    if (!listing.ok && /wrong password|encrypted/i.test(listing.stderr + listing.stdout)) info.encrypted = true;
    if (!listing.ok && info.entries === 0 && !info.encrypted) {
      return { ok: false, message: `7-Zip cannot open "${ctx.input.name}" as ${ctx.format.label}. ${describeRunFailure(listing, '7-Zip', processTimeoutMs)}`, tool };
    }
    if (info.encrypted) {
      return { ok: false, message: `"${ctx.input.name}" is password-protected. Decompilator does not guess passwords; unpack it yourself with the password, then decompile what is inside.`, tool };
    }
    if (info.bytes > budget.bytes) {
      return { ok: false, message: `"${ctx.input.name}" would unpack to ${formatBytes(info.bytes)}, more than the limit of ${formatBytes(budget.bytes)}. Unpacking stopped to protect your disk (this is how archive bombs are caught).`, tool };
    }
    if (info.entries > budget.files) {
      return { ok: false, message: `"${ctx.input.name}" holds ${info.entries.toLocaleString('en-US')} files, more than the limit of ${budget.files.toLocaleString('en-US')}.`, tool };
    }

    // 2. Unpack, watching the output size.
    ctx.progress.report({ message: `7-Zip: unpacking ${info.entries.toLocaleString('en-US')} file(s)…` });
    const abort = new AbortController();
    const onAbort = (): void => abort.abort();
    ctx.signal.addEventListener('abort', onAbort);
    let overLimit: string | undefined;
    const stopWatch = watchOutput(ctx.outDir, budget, (why) => {
      overLimit = why;
      abort.abort();
    });
    const onText = lineSplitter((line) => {
      const pct = /(\d{1,3})%/.exec(line);
      if (pct) ctx.progress.report({ message: `7-Zip: unpacking… ${pct[1]}%` });
    });
    let r: RunResult;
    try {
      r = await runProcess(sevenZip.path, {
        // -aou: rename instead of overwriting; a made-up password, so 7-Zip never asks for one.
        args: ['x', '-y', '-aou', NO_PASSWORD, '-bd', '-bb0', '-bsp1', '-sccUTF-8', `-o${ctx.outDir}`, staged],
        cwd: ctx.tempDir,
        timeoutMs: processTimeoutMs,
        signal: abort.signal,
        onStdout: onText,
        logger,
      });
    } finally {
      stopWatch();
      ctx.signal.removeEventListener('abort', onAbort);
    }
    if (overLimit) return { ok: false, message: `Unpacking "${ctx.input.name}" was stopped: ${overLimit} Unpacking stopped to protect your disk (this is how archive bombs are caught).`, tool };
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };

    const warnings: string[] = [];
    const links = await removeLinks(ctx.outDir);
    if (links > 0) warnings.push(`${links} symbolic link(s) in the archive were not kept.`);
    let written = await listOutput(ctx.outDir);
    if (written.length === 0) {
      return { ok: false, message: `7-Zip unpacked nothing from "${ctx.input.name}". ${describeRunFailure(r, '7-Zip', processTimeoutMs)}`, tool };
    }
    if (!r.ok) {
      const detail = lastMeaningfulLines(r.stderr || r.stdout, 4);
      warnings.push(`7-Zip reported problems (exit code ${r.exitCode ?? '?'}); some files may be missing or damaged.${detail ? `\n${detail}` : ''}`);
    }

    // A compressed single file: give it its original name instead of "input".
    if (SINGLE_FILE.has(formatId) && written.length === 1 && written[0]) {
      const wanted = singleFileName(ctx, written[0]);
      if (wanted !== written[0]) {
        await fs.rename(path.join(ctx.outDir, written[0]), path.join(ctx.outDir, wanted)).catch(() => undefined);
        written = await listOutput(ctx.outDir);
      }
    }

    const primary = await pickPrimary(ctx.outDir, formatId, written);
    if (formatId === 'msi') warnings.push('7-Zip unpacks an MSI with the internal names of its files and cabinets; lessmsi (Windows) restores the real names and folders.');
    if (formatId === 'nsis-installer' && !written.some((w) => /\.nsi$/i.test(w))) warnings.push('The installer script could not be rebuilt; the files it installs are shown as stored.');
    const main = mainFiles(written);
    return {
      ok: true,
      primary,
      language: primary ? languageFor(primary) : undefined,
      warnings,
      tool,
      children: { files: main, scan: true },
    };
  }
}

/** What `7z l -slt` says: entries, unpacked bytes, encryption. */
export function parseListing(text: string): { entries: number; bytes: number; encrypted: boolean } {
  // The archive's own properties come before the "----------" line; the entries after it.
  const start = text.indexOf('\n----------');
  const body = start >= 0 ? text.slice(start) : '';
  let entries = 0;
  let bytes = 0;
  let encrypted = false;
  let isFolder = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('Path = ')) {
      isFolder = false;
      entries++;
    } else if (line === 'Folder = +' || /^Attributes = D/.test(line)) {
      if (!isFolder) {
        isFolder = true;
        entries--;
      }
    } else if (line.startsWith('Size = ')) {
      const n = Number(line.slice(7));
      if (Number.isFinite(n)) bytes += n;
    } else if (line === 'Encrypted = +') encrypted = true;
  }
  return { entries: Math.max(0, entries), bytes, encrypted };
}

function stagedExtension(formatId: string, name: string): string {
  const byFormat: Record<string, string> = {
    '7z': '.7z',
    rar: '.rar',
    gzip: '.gz',
    bzip2: '.bz2',
    xz: '.xz',
    zstd: '.zst',
    tar: '.tar',
    cab: '.cab',
    iso9660: '.iso',
    deb: '.deb',
    rpm: '.rpm',
    cpio: '.cpio',
    ar: '.a',
    squashfs: '.squashfs',
    msi: '.msi',
  };
  // Self-extractors and installers keep their own extension (.exe), so 7-Zip opens the stub's payload.
  const ext = path.extname(name).toLowerCase();
  if (ext === '.exe' || formatId === 'nsis-installer') return ext || '.exe';
  return byFormat[formatId] ?? ext;
}

/** The name a compressed single file had before compression. */
function singleFileName(ctx: HandlerContext, current: string): string {
  const stored = ctx.format.details['originalName'];
  if (typeof stored === 'string' && stored.trim()) return outputName(path.basename(stored.replace(/\\/g, '/')), current);
  const base = ctx.input.name.replace(/\.(gz|tgz|bz2|tbz2?|xz|txz|zst|tzst)$/i, (m) => (/^\.t/i.test(m) ? '.tar' : ''));
  return outputName(base && base !== ctx.input.name ? base : `${ctx.input.name}.out`, current);
}

async function pickPrimary(outDir: string, formatId: string, written: readonly string[]): Promise<string | undefined> {
  if (formatId === 'nsis-installer') {
    const script = written.find((w) => /^\[NSIS\]\.nsi$/i.test(w)) ?? written.find((w) => /\.nsi$/i.test(w));
    if (script) return script;
  }
  for (const rel of ['README.md', 'README.txt', 'readme.txt', 'package.json', 'manifest.json']) if (written.includes(rel)) return rel;
  return findFirst(outDir, (rel) => !rel.includes('/') && /\.(md|txt|json|xml|ini|inf|nsi|iss)$/i.test(rel), 2000);
}
