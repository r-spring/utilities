import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { UserError } from '../types.js';
import type { Lookup } from '../toolchain/toolbox.js';
import { GHIDRA_SCRIPTS, ghidraScriptDir } from '../native/ghidraLaunch.js';
import { GhidraProjectStore } from '../native/ghidraProject.js';
import { findProgramBehind } from '../native/launcher.js';
import { readNativeTraits } from '../detect/native.js';
import { GhidraSessions } from '../native/ghidraSession.js';
import { decompileWorkers } from '../native/resources.js';
import { availabilityOf, exists, extensionForFormat, toolInfo } from './common.js';

export { ghidraScriptDir } from '../native/ghidraLaunch.js';
export { ghidraMaxMemory } from '../native/resources.js';
export { stagePdb } from '../native/ghidraProject.js';

/** Seconds Ghidra may spend on one function before it moves on. */
export const FUNCTION_TIMEOUT_SECONDS = 60;
/**
 * Seconds spent decompiling functions ahead (main first, then named functions);
 * the others are decompiled when their file is opened.
 */
export const AHEAD_SECONDS = 30;

/**
 * Ghidra headless: the user's installation, else the pinned Ghidra download (after a
 * prompt naming its size). Ghidra needs a JDK (it compiles its scripts); the toolbox
 * finds one or downloads Temurin JDK 25. A PDB next to a Windows program is handed
 * to Ghidra with it.
 *
 * The program is imported and analysed once into a project saved by its SHA-256
 * (`src/core/native/ghidraProject.ts`); a Ghidra session on that project
 * (`ghidraSession.ts`) writes the output: one C file per function in folders by
 * namespace or class, an index (functions, addresses, sizes, status), strings,
 * imports, exports, sections and the call graph. main (or WinMain, DllMain, else an
 * entry point) and the functions with names are decompiled ahead; the rest when
 * their file is opened, by the same session, without analysing again. The result
 * opens on main.
 */
export class GhidraHandler implements Handler {
  readonly id = 'native-ghidra';
  readonly displayName = 'Ghidra (native code decompiler)';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz', 'nuitka', 'cython-module'];
  readonly priority = 80;
  readonly externalTool = { id: 'ghidra', name: 'Ghidra' };
  readonly nativeCode = true;

  private async lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    const ghidra = await env.toolbox.lookupGhidra();
    // Not installed and not downloadable: nothing else matters.
    if (!ghidra.found && !ghidra.download) return [ghidra];
    // Found, or offered as a download: the JDK it needs is asked about in the same prompt.
    return [ghidra, await env.toolbox.lookupJava(env.toolbox.ghidraJavaMin(ghidra), true)];
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    for (const script of GHIDRA_SCRIPTS) {
      const file = path.join(ghidraScriptDir(env.resourcesDir), script);
      if (!(await exists(file))) return { available: false, reason: `The Ghidra script is missing from the extension (${file}).` };
    }
    const lookups = await this.lookups(env);
    const ghidra = lookups[0];
    return availabilityOf(lookups, ghidra?.found ? toolInfo(ghidra.tool, 'Ghidra') : undefined);
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const { toolbox, logger, processTimeoutMs, resourcesDir } = ctx.env;
    const [ghidra, java] = await toolbox.ensure(await this.lookups(ctx.env), {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with Ghidra`,
    });
    if (!ghidra?.home || !java) return { ok: false, message: 'Ghidra or its Java could not be set up.' };
    const tool: ToolInfo = toolInfo(ghidra, 'Ghidra');
    logger.info(`Ghidra ${ghidra.version ?? '?'} (${ghidra.source}) on Java ${java.version ?? '?'} (${java.source})`);

    // The window's sessions keep the program open for functions opened later; without
    // them (tests, a CLI) this run gets its own, with its project in the run's temp folder.
    const shared = ctx.env.nativeSessions;
    const sessions =
      shared ??
      new GhidraSessions({
        toolbox,
        resourcesDir,
        store: new GhidraProjectStore(path.join(ctx.tempDir, 'projects'), { logger }),
        logger,
        processTimeoutMs: () => processTimeoutMs,
        idleMs: 0,
      });
    const quickBytes = shared && ctx.quickLook ? ctx.env.quickLookBytes : undefined;
    const quick = quickBytes !== undefined && ctx.input.size >= quickBytes;
    try {
      const session = await sessions.openForRun(
        ctx.input.sha256,
        { path: ctx.input.path, name: ctx.input.name, extension: extensionForFormat(ctx.format.id, ctx.input.name) },
        { ghidra, java },
        { fresh: ctx.fresh === true, quick, fullOnly: !quick, signal: ctx.signal, progress: ctx.progress },
      );
      const related = await readNativeTraits(ctx.input.path)
        .then((traits) => findProgramBehind(ctx.input.path, session.info.functionCount, traits))
        .catch(() => undefined);
      ctx.progress.report({ message: 'Ghidra: decompiling main and the named functions…' });
      const summary = await session.export(ctx.outDir, {
        aheadSeconds: AHEAD_SECONDS,
        workers: decompileWorkers(),
        timeoutSeconds: FUNCTION_TIMEOUT_SECONDS,
        title: ctx.input.name,
        notes: related ? [related.reason, ...session.info.notes] : session.info.notes,
        timeoutMs: processTimeoutMs,
        signal: ctx.signal,
        progress: ctx.progress,
      });

      const warnings = [...session.state.warnings];
      if (summary.failed > 0) {
        warnings.push(`${summary.failed} of ${summary.decompiled + summary.failed} functions decompiled so far failed or timed out (${FUNCTION_TIMEOUT_SECONDS} s each); index.md lists them.`);
      }
      if (summary.total === 0) warnings.push('Ghidra found no functions in this file.');
      if (session.readOnlyCopy) warnings.push('This program is open in Ghidra in another VS Code window; this window used a copy of its analysis.');
      const primary = summary.primary && (await exists(path.join(ctx.outDir, ...summary.primary.split('/')))) ? summary.primary : 'index.md';
      logger.info(
        `${ctx.input.name}: ${summary.total} functions, ${summary.decompiled} decompiled, ${summary.failed} failed, ${summary.pending} when opened (${session.info.analysedNow ? 'analysed now' : 'saved analysis reused'})`,
      );
      const native = { total: summary.total, decompiled: summary.decompiled, failed: summary.failed, pending: summary.pending, quick: session.state.quick === true };
      return { ok: true, primary, language: primary.endsWith('.c') ? 'c' : 'markdown', warnings, tool, related, native };
    } catch (err) {
      if (ctx.signal.aborted) return { ok: false, message: 'Cancelled.', tool };
      if (err instanceof UserError) return { ok: false, message: err.message, tool };
      throw err;
    } finally {
      if (!shared) await sessions.dispose();
    }
  }
}
