import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, ChildHint, ChildRequest, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { describeRunFailure } from '../process/run.js';
import { DECOMPILER_JAVA_MIN, type Lookup } from '../toolchain/toolbox.js';
import { BYTECODE_TOOLS, lookupManagedTool } from '../toolchain/bytecodeTools.js';
import { documentClass, extractSwfAssets, obfuscatedNames, parseSwf, swfListing, swfSummary, type SwfMovie } from '../bytecode/swf.js';
import { availabilityOf, stageInput, toolInfo } from './common.js';
import { outputBase, readInput, runJava, tailText, writeOutput } from './bytecodeCommon.js';

/**
 * Flash SWF and Scaleform GFx movies.
 *
 * - JPEXS FFDec (GPL-3, Java, run as a separate process) decompiles the ActionScript
 *   1, 2 and 3 into scripts/.
 * - Decompilator itself writes the listing (classes, symbols, characters, tags) and
 *   pulls the embedded files it can write as they are into assets/: binary data,
 *   JPEG/PNG/GIF images, bitmaps as PNG, MP3 and uncompressed sounds. Binary data
 *   is offered for decompiling in turn: loaders hide the real movie there.
 * - The listing handler does the second part alone, when FFDec cannot run.
 */

interface Local {
  listing?: string;
  movie?: SwfMovie;
  children?: ChildRequest;
  warnings: string[];
  error?: string;
}

async function writeLocal(ctx: HandlerContext, base: string): Promise<Local> {
  let movie: SwfMovie;
  try {
    movie = parseSwf(await readInput(ctx));
  } catch (err) {
    return { warnings: [], error: err instanceof Error ? err.message : String(err) };
  }
  const { assets, skipped } = extractSwfAssets(movie);
  for (const a of assets) await writeOutput(ctx, a.path, a.data);
  const listing = await writeOutput(ctx, `${base}.listing.txt`, swfListing(movie, { fileName: ctx.input.name, assets, skipped }));

  const warnings: string[] = [];
  const odd = obfuscatedNames(movie);
  if (odd.length) warnings.push(`${odd.length} class name(s) are not valid identifiers: the movie was obfuscated, and the original names cannot be recovered. FFDec writes such names as §…§.`);
  if (movie.problems.length) warnings.push(`The movie is damaged: ${movie.problems.slice(0, 2).join(' ')}`);

  const binary = assets.filter((a) => a.path.startsWith('assets/binary/'));
  const files: ChildHint[] = binary
    .filter((a) => a.path.endsWith('.swf'))
    .map((a) => ({ path: a.path, note: `a Flash movie inside binary data ${a.character.id}${a.character.name ? ` (${a.character.name})` : ''}` }));
  const children: ChildRequest | undefined = binary.length ? { files, scan: ['assets/binary'] } : undefined;
  return { listing, movie, warnings, ...(children ? { children } : {}) };
}

/** The .as files FFDec wrote, relative to the output folder. */
async function scriptsIn(outDir: string, limit = 200_000): Promise<string[]> {
  const found: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    const entries = await fs.readdir(path.join(outDir, ...rel.split('/')), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (found.length >= limit) return;
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(child);
      else if (e.isFile() && e.name.endsWith('.as')) found.push(child);
    }
  };
  await walk('scripts');
  return found.sort();
}

/** The document class for ActionScript 3, frame 1 for ActionScript 1/2, else the first script. */
function primaryScript(scripts: string[], movie: SwfMovie | undefined): string | undefined {
  const doc = movie ? documentClass(movie) : undefined;
  if (doc) {
    const want = `scripts/${doc.split('.').join('/')}.as`;
    if (scripts.includes(want)) return want;
  }
  return scripts.find((s) => /^scripts\/frame_1\/DoAction(_\d+)?\.as$/.test(s)) ?? scripts[0];
}

export class SwfFfdecHandler implements Handler {
  readonly id = 'swf-ffdec';
  readonly displayName = 'JPEXS FFDec (Flash decompiler)';
  readonly formats = ['swf'];
  readonly priority = 100;
  readonly externalTool = { id: 'ffdec', name: 'JPEXS FFDec' };

  private lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    return Promise.all([env.toolbox.lookupJava(DECOMPILER_JAVA_MIN), lookupManagedTool(env.toolbox, BYTECODE_TOOLS.ffdec)]);
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const lookups = await this.lookups(env);
    const jar = lookups[1];
    return availabilityOf(lookups, jar?.found ? toolInfo(jar.tool, 'JPEXS FFDec') : { name: 'JPEXS FFDec', version: jar && !jar.found ? jar.download?.version : undefined });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const [java, jar] = await ctx.env.toolbox.ensure(await this.lookups(ctx.env), {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with JPEXS FFDec`,
    });
    if (!java || !jar) return { ok: false, message: 'JPEXS FFDec or Java could not be set up.' };
    const tool: ToolInfo = toolInfo(jar, 'JPEXS FFDec');
    const base = outputBase(ctx, 'movie');
    const local = await writeLocal(ctx, base);
    const staged = await stageInput(ctx, '.swf');

    // FFDec gives up on one method after -timeout seconds and on the whole export after
    // -exportTimeout, so it stops by itself, with what it has, before the process cap.
    const exportSeconds = Math.max(60, Math.floor(ctx.env.processTimeoutMs / 1000) - 30);
    ctx.progress.report({ message: 'FFDec: decompiling ActionScript…' });
    const r = await runJava(
      ctx,
      java,
      ['-jar', jar.path, '-onerror', 'ignore', '-timeout', '60', '-exportTimeout', String(exportSeconds), '-export', 'script', ctx.outDir, staged],
      { name: 'FFDec' },
    );
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };

    const scripts = await scriptsIn(ctx.outDir);
    const why = r.ok ? 'FFDec wrote no scripts' : describeRunFailure(r, 'FFDec', ctx.env.processTimeoutMs).split('\n')[0];
    const detail = tailText(r);
    const warnings = [...local.warnings];
    if (local.error) warnings.push(`Decompilator could not read the movie itself (${local.error}), so there is no listing of its assets.`);
    if (scripts.length > 0) {
      if (!r.ok) warnings.push(`FFDec stopped with an error (${why}${detail ? `: ${detail}` : ''}); the scripts it wrote are shown.`);
      return { ok: true, primary: primaryScript(scripts, local.movie), warnings, tool, children: local.children };
    }
    if (local.listing) {
      const none = local.movie && swfSummary(local.movie).as === 'none';
      warnings.unshift(none ? 'The movie holds no ActionScript; the listing shows what it does hold.' : `FFDec could not decompile this movie (${why}${detail ? `: ${detail}` : ''}), so the listing is shown instead.`);
      return { ok: true, primary: local.listing, warnings, tool, children: local.children };
    }
    return { ok: false, message: `${why}${detail ? `: ${detail}` : ''}. ${local.error ? `The movie cannot be read: ${local.error}.` : ''}`.trim(), tool };
  }
}

export class SwfListingHandler implements Handler {
  readonly id = 'swf-listing';
  readonly displayName = 'Flash movie listing and assets (built in)';
  readonly formats = ['swf'];
  /** Below FFDec: used when it is missing, declined or fails. */
  readonly priority = 10;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true, tool: { name: 'Decompilator listing' } });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const local = await writeLocal(ctx, outputBase(ctx, 'movie'));
    if (!local.listing) return { ok: false, message: `The movie cannot be read: ${local.error ?? 'unknown error'}.` };
    const none = local.movie && swfSummary(local.movie).as === 'none';
    const warnings = [
      none
        ? 'The movie holds no ActionScript; the listing shows what it does hold.'
        : 'This is a listing of the classes, symbols and assets, not decompiled ActionScript. Use "Decompile With…" and JPEXS FFDec for the code.',
      ...local.warnings,
    ];
    return { ok: true, primary: local.listing, warnings, tool: { name: 'Decompilator listing' }, children: local.children };
  }
}
