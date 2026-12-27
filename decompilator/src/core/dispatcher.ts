import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  Attempt,
  Availability,
  DetectionReport,
  ExternalTool,
  FormatId,
  FormatMatch,
  Handler,
  HandlerEnvironment,
  HandlerOutcome,
  ProgressReporter,
  RunBudget,
} from './types.js';
import { UserError, errorMessage, nullProgress } from './types.js';
import { detectFile } from './detect/index.js';
import type { HandlerRegistry } from './registry.js';
import type { DownloadInfo } from './toolchain/manager.js';
import { DownloadDeclinedError } from './toolchain/toolbox.js';
import { folderStats, type CacheEntry, type ResultCache, type ResultRecord } from './cache.js';
import { sha256File } from './util/hash.js';
import { runLayers, type LayeredOptions, type LayeredOutcome } from './pipeline.js';

export interface ConfirmRequest {
  tool: ExternalTool;
  handler: Handler;
  filePath: string;
  /** What has to be downloaded first, when the tool is not on this computer. */
  downloads: readonly DownloadInfo[];
}

/**
 * - `true`: run the tool. A download it needs is asked about separately.
 * - `'download'`: run it, and get what `downloads` lists without asking again.
 * - `false`: do not run it; the next handler is tried.
 * - `'stop'`: end the whole run.
 */
export type ConfirmAnswer = boolean | 'download' | 'stop';

export interface DispatcherDeps {
  registry: HandlerRegistry;
  env: HandlerEnvironment;
  cache: ResultCache;
  /** Asked before a handler starts an external program. */
  confirmExternal?: ((req: ConfirmRequest) => Promise<ConfirmAnswer>) | undefined;
  /** Parent folder for per-run scratch folders. Defaults to the OS temp folder. */
  tempRoot?: string | undefined;
  extensionVersion?: string | undefined;
}

export interface CandidateInfo {
  handler: Handler;
  format: FormatMatch;
  availability: Availability;
}

export interface IdentifyResult {
  report: DetectionReport;
  /** Handlers for the detected formats, in the order they would be tried. */
  candidates: CandidateInfo[];
  /** Detected formats no handler takes yet. */
  unhandled: FormatMatch[];
  /** Every other handler (can be forced with "Decompile with…"). */
  others: CandidateInfo[];
}

/**
 * Answers given during one run, so a layered run asks about each program and download
 * once, not once per file.
 */
export interface RunSession {
  /** External tools the user allowed for this run. */
  allowedTools: Set<string>;
  /** External tools the user refused for this run. */
  declinedTools: Set<string>;
  /** Handlers whose download the user refused for this run. */
  declinedHandlers: Set<string>;
  /** The user ended the run from a prompt; files not reached yet are left alone. */
  stopped?: boolean | undefined;
}

export function newSession(): RunSession {
  return { allowedTools: new Set(), declinedTools: new Set(), declinedHandlers: new Set() };
}

export interface DecompileOptions {
  /** Run this handler only, even if detection did not pick it. */
  handlerId?: string | undefined;
  /** Run again even when a cached result exists. */
  ignoreCache?: boolean | undefined;
  /** With `ignoreCache`: write the result anew from the saved analysis. */
  keepAnalysis?: boolean | undefined;
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
  /** The file's SHA-256 when the caller already has it (files inside other files are not put in the hash index). */
  sha256?: string | undefined;
  /** The detection report when the caller already has it. */
  report?: DetectionReport | undefined;
  session?: RunSession | undefined;
  /** "child" for files found inside another one during a layered run. */
  layer?: 'root' | 'child' | undefined;
  /** Leave native-code decompilers (Ghidra) out. */
  excludeNative?: boolean | undefined;
  /** What is left of a layered run's limits. */
  budget?: RunBudget | undefined;
}

export type DecompileOutcome =
  | {
      status: 'ok';
      entry: CacheEntry;
      fromCache: boolean;
      attempts: Attempt[];
      report: DetectionReport;
    }
  | { status: 'failed'; message: string; attempts: Attempt[]; report?: DetectionReport | undefined }
  | { status: 'cancelled'; attempts: Attempt[] };

interface Candidate {
  handler: Handler;
  format: FormatMatch;
}

export class Dispatcher {
  constructor(private readonly deps: DispatcherDeps) {}

  /** Detection plus which handlers would run, and whether each can. */
  async identify(filePath: string): Promise<IdentifyResult> {
    await this.requireFile(filePath);
    const report = await detectFile(filePath);
    const candidates = await this.withAvailability(this.candidates(report));
    const used = new Set(candidates.map((c) => c.handler.id));
    const unhandled = report.matches.filter((m) => !this.deps.registry.hasHandlerFor(m.id));
    const others = await this.withAvailability(
      this.deps.registry
        .all()
        .filter((h) => !used.has(h.id))
        .map((h) => ({ handler: h, format: forcedFormat(h) })),
    );
    return { report, candidates, unhandled, others };
  }

  async decompile(filePath: string, opts: DecompileOptions = {}): Promise<DecompileOutcome> {
    const { registry, env, cache } = this.deps;
    const logger = env.logger;
    const progress = opts.progress ?? nullProgress;
    const signal = opts.signal ?? new AbortController().signal;
    const attempts: Attempt[] = [];
    const startedAt = new Date();
    const name = path.basename(filePath);

    let stat: Stats;
    try {
      stat = await this.requireFile(filePath);
    } catch (err) {
      return { status: 'failed', message: errorMessage(err), attempts };
    }

    progress.report({ message: 'reading the file…' });
    const tHash = Date.now();
    let sha256: string;
    try {
      if (opts.sha256 !== undefined) sha256 = opts.sha256;
      else if (opts.layer === 'child') sha256 = await sha256File(filePath, signal);
      else sha256 = (await cache.hashFile(filePath, stat, signal)).sha256;
    } catch (err) {
      if (signal.aborted) return { status: 'cancelled', attempts };
      return { status: 'failed', message: `Could not read "${name}": ${errorMessage(err)}`, attempts };
    }
    const hashMs = Date.now() - tHash;

    progress.report({ message: 'identifying the format…' });
    const tDetect = Date.now();
    let report: DetectionReport;
    try {
      report = opts.report ?? (await detectFile(filePath));
    } catch (err) {
      return { status: 'failed', message: `Could not read "${name}": ${errorMessage(err)}`, attempts };
    }
    const detectMs = Date.now() - tDetect;
    logger.info(`${name}: ${report.matches.map((m) => `${m.id} (${Math.round(m.confidence * 100)}%)`).join(', ') || 'no format detected'}`);

    let candidates: Candidate[];
    if (opts.handlerId) {
      const handler = registry.get(opts.handlerId);
      if (!handler) return { status: 'failed', message: `There is no handler "${opts.handlerId}".`, attempts, report };
      candidates = [{ handler, format: report.matches.find((m) => handler.formats.includes(m.id)) ?? forcedFormat(handler) }];
    } else {
      candidates = this.candidates(report);
      if (opts.excludeNative) candidates = candidates.filter((c) => !c.handler.nativeCode);
    }
    if (candidates.length === 0) {
      return { status: 'failed', message: noHandlerMessage(report), attempts, report };
    }

    if (!opts.ignoreCache) {
      for (const c of candidates) {
        const hit = await cache.get(sha256, c.handler.id);
        if (hit && (await this.isSecondBest(hit, (h) => candidates.some((x) => x.handler.id === h.id), opts.session))) {
          logger.info(`${name}: not using the saved result of ${c.handler.id}: a handler that was left out then can run now`);
          continue;
        }
        if (hit) {
          await cache.touch(hit);
          logger.info(`${name}: using the cached result of ${c.handler.id}`);
          attempts.push({ handlerId: c.handler.id, handlerName: c.handler.displayName, formatId: hit.record.format.id, outcome: 'cached' });
          return { status: 'ok', entry: hit, fromCache: true, attempts, report };
        }
      }
    }

    let declinedExternal = false;
    const session = opts.session;
    const tempRoot = this.deps.tempRoot ?? os.tmpdir();
    for (const c of candidates) {
      if (signal.aborted) return { status: 'cancelled', attempts };
      const h = c.handler;
      const base = { handlerId: h.id, handlerName: h.displayName, formatId: c.format.id };

      let availability: Availability;
      try {
        availability = await h.available(env);
      } catch (err) {
        availability = { available: false, reason: errorMessage(err) };
      }
      if (!availability.available) {
        logger.info(`${h.id}: not available: ${availability.reason}`);
        attempts.push({ ...base, outcome: 'unavailable', reason: availability.reason });
        continue;
      }
      if (session?.declinedHandlers.has(h.id)) {
        attempts.push({ ...base, outcome: 'declined', reason: `You declined what ${h.displayName} needs earlier in this run.` });
        continue;
      }
      const downloads = availability.downloads ?? [];
      let runEnv = env;
      if (h.externalTool && this.deps.confirmExternal && !session?.allowedTools.has(h.externalTool.id)) {
        if (declinedExternal || session?.declinedTools.has(h.externalTool.id)) {
          attempts.push({ ...base, outcome: 'skipped', reason: `You chose not to run ${h.externalTool.name} in this run.` });
          continue;
        }
        const answer = await this.deps.confirmExternal({ tool: h.externalTool, handler: h, filePath, downloads });
        if (answer === 'stop') {
          if (session) session.stopped = true;
          attempts.push({ ...base, outcome: 'declined', reason: 'You ended the run.' });
          return { status: 'cancelled', attempts };
        }
        if (!answer) {
          declinedExternal = true;
          session?.declinedTools.add(h.externalTool.id);
          attempts.push({ ...base, outcome: 'declined', reason: `You chose not to run ${h.externalTool.name}.` });
          continue;
        }
        session?.allowedTools.add(h.externalTool.id);
        // The yes covers these downloads, for this handler on this file, and nothing after it.
        if (answer === 'download') runEnv = { ...env, toolbox: env.toolbox.withApproved(downloads.map((d) => d.id)) };
      }

      logger.info(`${name}: running ${h.id} for format ${c.format.id}`);
      progress.report({ message: `${h.displayName}…` });
      const pending = await cache.begin(sha256, h.id);
      const tempDir = await fs.mkdtemp(path.join(tempRoot, 'decompilator-'));
      const tRun = Date.now();
      let outcome: HandlerOutcome;
      let declinedDownload: string | undefined;
      try {
        outcome = await h.run({
          input: { path: filePath, name, size: stat.size, sha256 },
          format: c.format,
          report,
          outDir: pending.outputDir,
          tempDir,
          signal,
          progress,
          env: runEnv,
          fresh: opts.ignoreCache === true && opts.keepAnalysis !== true,
          quickLook: opts.layer !== 'child' && opts.keepAnalysis !== true,
          budget: opts.budget,
        });
      } catch (err) {
        if (err instanceof DownloadDeclinedError) declinedDownload = err.message;
        else if (!(err instanceof UserError)) logger.error(`${h.id} threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        outcome = { ok: false, message: errorMessage(err) };
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
      }
      const runMs = Date.now() - tRun;

      if (signal.aborted) {
        await pending.discard();
        attempts.push({ ...base, outcome: 'failed', reason: 'Cancelled.', durationMs: runMs });
        return { status: 'cancelled', attempts };
      }
      if (declinedDownload !== undefined) {
        session?.declinedHandlers.add(h.id);
        await pending.discard();
        attempts.push({ ...base, outcome: 'declined', reason: declinedDownload, durationMs: runMs });
        continue;
      }
      if (!outcome.ok) {
        await pending.discard();
        logger.warn(`${h.id} failed: ${outcome.message}`);
        attempts.push({ ...base, outcome: 'failed', reason: outcome.message, durationMs: runMs });
        continue;
      }

      const warnings = [...declinedWarnings(attempts, h), ...this.skippedFormatWarnings(report, c.format), ...report.warnings, ...(outcome.warnings ?? [])];
      let primary = outcome.primary?.replace(/\\/g, '/');
      if (primary && !(await fileExists(path.join(pending.outputDir, ...primary.split('/'))))) {
        warnings.push(`The handler named "${primary}" as the main file, but it was not written.`);
        primary = undefined;
      }
      attempts.push({ ...base, outcome: 'ok', durationMs: runMs });
      const stats = await folderStats(pending.outputDir);
      const record: ResultRecord = {
        schema: 1,
        source: { path: filePath, name, size: stat.size, sha256, mtimeMs: stat.mtimeMs },
        format: c.format,
        handler: { id: h.id, displayName: h.displayName },
        tool: outcome.tool ?? (availability.tool ? availability.tool : null),
        primary: primary ?? null,
        language: primary ? (outcome.language ?? null) : null,
        warnings,
        attempts,
        timings: { startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), hashMs, detectMs, runMs },
        stats,
        extensionVersion: this.deps.extensionVersion ?? 'dev',
        layer: opts.layer ?? 'root',
        ...(outcome.children ? { children: sanitizeChildren(outcome.children) } : {}),
        ...(outcome.related ? { related: outcome.related } : {}),
        ...(outcome.native ? { native: outcome.native } : {}),
      };
      let entry: CacheEntry;
      try {
        entry = await pending.commit(record);
      } catch (err) {
        await pending.discard();
        return { status: 'failed', message: `The result could not be saved: ${errorMessage(err)}`, attempts, report };
      }
      void cache.evict({ sha256, handlerId: h.id }).catch((err: unknown) => logger.warn(`cache eviction failed: ${errorMessage(err)}`));
      return { status: 'ok', entry, fromCache: false, attempts, report };
    }

    return { status: 'failed', message: failureMessage(name, report, attempts), attempts, report };
  }

  /**
   * Decompile a file and, layer by layer, what is inside it: "follow" takes the first
   * layer plus the files each handler names as the main content (Decompile), "deep" takes
   * everything worth decompiling (Decompile Deeply). See pipeline.ts.
   */
  decompileLayers(filePath: string, opts: LayeredOptions): Promise<LayeredOutcome> {
    return runLayers(this, this.deps, filePath, opts);
  }

  /**
   * A saved result can be second best: the user said no to the right tool, or it was not
   * there. True when such a tool can run now, so that the file is done again (and the
   * question asked again) instead of showing the second best forever. `usable` says which
   * handlers this run would try.
   */
  async isSecondBest(saved: CacheEntry, usable: (h: Handler) => boolean, session?: RunSession): Promise<boolean> {
    for (const a of saved.record.attempts) {
      if (a.outcome !== 'declined' && a.outcome !== 'skipped' && a.outcome !== 'unavailable') continue;
      const h = this.deps.registry.get(a.handlerId);
      if (!h || !usable(h)) continue;
      // Refused earlier in this same run: the answer stands.
      if (session?.declinedHandlers.has(h.id) || (h.externalTool && session?.declinedTools.has(h.externalTool.id))) continue;
      if (await this.canRun(h)) return true;
    }
    return false;
  }

  /** Whether a handler that `usable` accepts can open this format now. */
  async canOpen(format: FormatId, usable: (h: Handler) => boolean): Promise<boolean> {
    for (const h of this.deps.registry.candidatesFor(format)) if (usable(h) && (await this.canRun(h))) return true;
    return false;
  }

  private async canRun(h: Handler): Promise<boolean> {
    return (await h.available(this.deps.env).catch(() => undefined))?.available === true;
  }

  /**
   * Handlers for each detected format in rank order, each handler once, with the best format
   * it takes. An Inno Setup installer is never sent to a native-code decompiler by itself:
   * that shows Inno Setup's own code, after a large download, and nothing of the program
   * inside. "Decompile With…" still offers it.
   */
  candidates(report: DetectionReport): Candidate[] {
    const seen = new Set<string>();
    const out: Candidate[] = [];
    let installer = false;
    for (const m of report.matches) {
      if (m.id === INNO_INSTALLER) installer = true;
      for (const h of this.deps.registry.candidatesFor(m.id)) {
        if (seen.has(h.id) || (installer && h.nativeCode)) continue;
        seen.add(h.id);
        out.push({ handler: h, format: m });
      }
    }
    return out;
  }

  private async withAvailability(list: Candidate[]): Promise<CandidateInfo[]> {
    return Promise.all(
      list.map(async (c) => {
        let availability: Availability;
        try {
          availability = await c.handler.available(this.deps.env);
        } catch (err) {
          availability = { available: false, reason: errorMessage(err) };
        }
        return { ...c, availability };
      }),
    );
  }

  /** Formats ranked above the one we used that no handler can open yet. */
  private skippedFormatWarnings(report: DetectionReport, used: FormatMatch): string[] {
    const out: string[] = [];
    for (const m of report.matches) {
      if (m.id === used.id) break;
      if (!this.deps.registry.hasHandlerFor(m.id)) {
        out.push(`This file is also a ${m.label}, which Decompilator cannot open yet; this result shows it as ${used.label}.`);
      }
    }
    return out;
  }

  private async requireFile(filePath: string): Promise<Stats> {
    let stat: Stats;
    try {
      stat = await fs.stat(filePath);
    } catch (err) {
      throw new UserError(`Cannot open "${filePath}": ${errorMessage(err)}`);
    }
    if (stat.isDirectory()) {
      throw new UserError(`"${path.basename(filePath)}" is a folder. Decompilator works on single files; pick a file inside it.`);
    }
    if (!stat.isFile()) throw new UserError(`"${path.basename(filePath)}" is not a regular file.`);
    return stat;
  }
}

/** The format given to a handler the user forced when detection found nothing it takes. */
export function forcedFormat(handler: Handler): FormatMatch {
  return {
    id: handler.formats[0] ?? 'unknown',
    label: 'not detected (handler chosen by you)',
    confidence: 0,
    details: { forced: true },
    evidence: 'You picked this handler; detection did not find a format it takes.',
  };
}

const INNO_INSTALLER = 'inno-installer';

/** Says that a result is second best because the user said no to a tool. */
function declinedWarnings(attempts: readonly Attempt[], used: Handler): string[] {
  const refused = attempts.filter((a) => a.outcome === 'declined');
  const names = (refused.length > 0 ? refused : attempts.filter((a) => a.outcome === 'skipped')).map((a) => a.handlerName);
  if (names.length === 0) return [];
  return [`You said no to ${names.join(' and ')}, so this is only what "${used.displayName}" can show. Decompile the file again to be asked again.`];
}

function noHandlerMessage(report: DetectionReport): string {
  if (report.matches.length === 0) {
    return report.size === 0
      ? `"${report.name}" is empty.`
      : `Decompilator does not recognise the format of "${report.name}". Use "Identify File Format" for details, or "Decompile With…" to try a handler anyway.`;
  }
  const labels = report.matches.map((m) => m.label);
  return `Decompilator cannot open ${labels.join(' / ')} yet.${report.warnings.length ? ` ${report.warnings.join(' ')}` : ''}`;
}

export function failureMessage(name: string, report: DetectionReport, attempts: Attempt[]): string {
  const what = report.matches[0]?.label ?? 'unknown format';
  const lines = attempts.map((a) => `• ${a.handlerName}: ${(a.reason ?? a.outcome).split('\n')[0]}`);
  const allUnavailable = attempts.length > 0 && attempts.every((a) => a.outcome === 'unavailable');
  const head = allUnavailable
    ? `No tool that can open "${name}" (${what}) is set up.`
    : `Could not decompile "${name}" (${what}).`;
  const hint = report.matches.some((m) => m.id === INNO_INSTALLER) ? ['To read the code of the setup program itself, choose "Decompile With…" and Ghidra.'] : [];
  return [head, ...lines, ...hint].join('\n');
}

/** Keep only well-formed child requests: relative paths without ".." or absolute parts. */
function sanitizeChildren(req: import('./types.js').ChildRequest): import('./types.js').ChildRequest {
  const okPath = (p: string): boolean => p.length > 0 && !p.startsWith('/') && !/^[a-zA-Z]:/.test(p) && !p.split('/').some((s) => s === '..' || s === '');
  const files = (req.files ?? [])
    .map((f) => ({ ...f, path: f.path.replace(/\\/g, '/') }))
    .filter((f) => okPath(f.path))
    .map((f) => ({ path: f.path, ...(f.main ? { main: true } : {}), ...(f.note ? { note: f.note } : {}) }));
  const scan = Array.isArray(req.scan) ? (req.scan as readonly string[]).map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '')).filter(okPath) : req.scan === true;
  return { ...(files.length > 0 ? { files } : {}), ...(scan === true || (Array.isArray(scan) && scan.length > 0) ? { scan } : {}) };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}
