import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { describeRunFailure } from '../process/run.js';
import { DECOMPILER_JAVA_MIN, type Lookup } from '../toolchain/toolbox.js';
import { BYTECODE_TOOLS, lookupManagedTool } from '../toolchain/bytecodeTools.js';
import { luaListing, parseLuaChunk } from '../bytecode/lua.js';
import { luajitListing, parseLuajitChunk } from '../bytecode/luajit.js';
import { availabilityOf, stageInput, toolInfo } from './common.js';
import { nonEmptyFile, outputBase, readInput, runJava, runTool, tailText, writeOutput } from './bytecodeCommon.js';

/**
 * Lua and LuaJIT bytecode.
 *
 * - Lua 5.0 to 5.4: unluac (MIT, Java) decompiles; the listing is written next to it.
 * - LuaJIT: LuaJIT Decompiler v2 (MIT) where it runs (Windows); the listing everywhere.
 * - The listing handler needs nothing external and is the fallback for both.
 *
 * When a decompiler fails, the handler still succeeds with the listing as the main
 * file and says why, so the user always gets something to read.
 */

interface Listing {
  file: string;
  text: string;
}

async function luaListingFor(ctx: HandlerContext, base: string): Promise<Listing | { error: string }> {
  try {
    const bytes = await readInput(ctx);
    if (ctx.format.id === 'luajit-bytecode') return { file: `${base}.listing.txt`, text: luajitListing(parseLuajitChunk(bytes), { fileName: ctx.input.name }) };
    return { file: `${base}.listing.txt`, text: luaListing(parseLuaChunk(bytes), { fileName: ctx.input.name }) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function strippedWarning(ctx: HandlerContext): string[] {
  return ctx.format.details['stripped'] === true
    ? ['The bytecode is stripped: local variable and upvalue names and line numbers were removed when it was compiled, so the names in this code are invented.']
    : [];
}

function modifiedWarning(ctx: HandlerContext): string[] {
  const f = ctx.format.details['format'];
  return typeof f === 'number' && f !== 0 ? [`The bytecode uses a non-standard format (format byte ${f}): a modified Lua. The result may be wrong where the opcodes differ from standard Lua.`] : [];
}

// ---------------------------------------------------------------------------
// unluac
// ---------------------------------------------------------------------------

export class LuaUnluacHandler implements Handler {
  readonly id = 'lua-unluac';
  readonly displayName = 'unluac (Lua decompiler)';
  readonly formats = ['lua-bytecode'];
  readonly priority = 100;
  readonly externalTool = { id: 'unluac', name: 'unluac' };

  private lookups(env: HandlerEnvironment): Promise<Lookup[]> {
    return Promise.all([env.toolbox.lookupJava(DECOMPILER_JAVA_MIN), lookupManagedTool(env.toolbox, BYTECODE_TOOLS.unluac)]);
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    const lookups = await this.lookups(env);
    const jar = lookups[1];
    return availabilityOf(lookups, jar?.found ? toolInfo(jar.tool, 'unluac') : { name: 'unluac', version: jar && !jar.found ? jar.download?.version : undefined });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const [java, jar] = await ctx.env.toolbox.ensure(await this.lookups(ctx.env), {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with unluac`,
    });
    if (!java || !jar) return { ok: false, message: 'unluac or Java could not be set up.' };
    const tool: ToolInfo = toolInfo(jar, 'unluac');
    const base = outputBase(ctx, 'chunk');
    const staged = await stageInput(ctx, '.luac');
    const luaFile = `${base}.lua`;
    const warnings = [...modifiedWarning(ctx), ...strippedWarning(ctx)];

    ctx.progress.report({ message: 'unluac: decompiling…' });
    const r = await runJava(ctx, java, ['-cp', jar.path, 'unluac.Main', '-o', path.join(ctx.outDir, luaFile), staged], { name: 'unluac' });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };
    const decompiled = r.ok && (await nonEmptyFile(path.join(ctx.outDir, luaFile)));

    // The listing: Decompilator's own, else unluac's disassembler.
    const listing = await luaListingFor(ctx, base);
    let listingFile: string | undefined;
    if ('text' in listing) listingFile = await writeOutput(ctx, listing.file, listing.text);
    else {
      const disFile = `${base}.unluac-disassembly.txt`;
      const d = await runJava(ctx, java, ['-cp', jar.path, 'unluac.Main', '--disassemble', '-o', path.join(ctx.outDir, disFile), staged], { name: 'unluac' });
      if (d.cancelled) return { ok: false, message: 'Cancelled.', tool };
      if (d.ok && (await nonEmptyFile(path.join(ctx.outDir, disFile)))) listingFile = disFile;
      if (decompiled) warnings.push(`No listing from Decompilator's reader (${listing.error})${listingFile ? '; unluac\'s disassembly is included instead' : ''}.`);
    }

    if (decompiled) return { ok: true, primary: luaFile, language: 'lua', warnings, tool };
    await fs.rm(path.join(ctx.outDir, luaFile), { force: true });
    const why = r.ok ? 'unluac wrote no code' : describeRunFailure(r, 'unluac', ctx.env.processTimeoutMs).split('\n')[0];
    const detail = tailText(r);
    if (!listingFile) {
      return { ok: false, message: `${why}${detail ? `: ${detail}` : ''}. No listing could be made either: ${'error' in listing ? listing.error : ''}`, tool };
    }
    warnings.unshift(`unluac could not decompile this file (${why}${detail ? `: ${detail}` : ''}), so the bytecode listing is shown instead.`);
    return { ok: true, primary: listingFile, warnings, tool };
  }
}

// ---------------------------------------------------------------------------
// LuaJIT Decompiler v2 (Windows)
// ---------------------------------------------------------------------------

/** One file rarely takes more than seconds; the tool shows a hidden message box on some errors, so cap it. */
const LJD_TIMEOUT_MS = 5 * 60 * 1000;

export class LuajitDecompilerHandler implements Handler {
  readonly id = 'luajit-decompiler-v2';
  readonly displayName = 'LuaJIT Decompiler v2';
  readonly formats = ['luajit-bytecode'];
  readonly priority = 100;
  readonly externalTool = { id: 'luajit-decompiler-v2', name: 'LuaJIT Decompiler v2' };

  async available(env: HandlerEnvironment): Promise<Availability> {
    const l = await lookupManagedTool(env.toolbox, BYTECODE_TOOLS.luajitDecompiler);
    return availabilityOf([l], l.found ? toolInfo(l.tool, 'LuaJIT Decompiler v2') : { name: 'LuaJIT Decompiler v2', version: l.download?.version });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    if (ctx.format.details['endianness'] === 'big') {
      return { ok: false, message: 'LuaJIT Decompiler v2 reads little-endian bytecode only; this file is big-endian.' };
    }
    const [exe] = await ctx.env.toolbox.ensure([await lookupManagedTool(ctx.env.toolbox, BYTECODE_TOOLS.luajitDecompiler)], {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with LuaJIT Decompiler v2`,
    });
    if (!exe) return { ok: false, message: 'LuaJIT Decompiler v2 could not be set up.' };
    const tool = toolInfo(exe, 'LuaJIT Decompiler v2');
    const base = outputBase(ctx, 'chunk');
    const staged = await stageInput(ctx, '.ljbc');
    const outTmp = path.join(ctx.tempDir, 'out');
    await fs.mkdir(outTmp, { recursive: true });
    const warnings = strippedWarning(ctx);

    ctx.progress.report({ message: 'LuaJIT Decompiler v2: decompiling…' });
    // -s: no message boxes, skip what fails; -f: overwrite without asking.
    const r = await runTool(ctx, exe.path, [staged, '-o', outTmp, '-s', '-f'], { name: 'luajit-decompiler-v2', timeoutMs: LJD_TIMEOUT_MS });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };
    const produced = path.join(outTmp, 'input.lua');
    const decompiled = await nonEmptyFile(produced);
    if (decompiled) await fs.copyFile(produced, path.join(ctx.outDir, `${base}.lua`));

    const listing = await luaListingFor(ctx, base);
    const listingFile = 'text' in listing ? await writeOutput(ctx, listing.file, listing.text) : undefined;
    if (decompiled) {
      if (!r.ok) warnings.push(`LuaJIT Decompiler v2 ${r.timedOut ? 'ran out of time' : `exited with code ${r.exitCode ?? '?'}`}; the code may be incomplete.`);
      if (!listingFile && 'error' in listing) warnings.push(`No bytecode listing: ${listing.error}`);
      return { ok: true, primary: `${base}.lua`, language: 'lua', warnings, tool };
    }
    const why = r.timedOut
      ? 'it ran out of time (it stops and waits for a click on some errors)'
      : r.error
        ? describeRunFailure(r, 'LuaJIT Decompiler v2').split('\n')[0]
        : 'it wrote no code (it prints its reasons only to a console window)';
    if (!listingFile) return { ok: false, message: `LuaJIT Decompiler v2 failed: ${why}. No listing could be made either: ${'error' in listing ? listing.error : ''}`, tool };
    warnings.unshift(`LuaJIT Decompiler v2 could not decompile this file (${why}), so the bytecode listing is shown instead.`);
    return { ok: true, primary: listingFile, warnings, tool };
  }
}

// ---------------------------------------------------------------------------
// Listing only (in-process)
// ---------------------------------------------------------------------------

export class LuaListingHandler implements Handler {
  readonly id = 'lua-listing';
  readonly displayName = 'Lua and LuaJIT bytecode listing (built in)';
  readonly formats = ['lua-bytecode', 'luajit-bytecode'];
  /** Below the decompilers: used when they are missing, declined or fail. */
  readonly priority = 10;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true, tool: { name: 'Decompilator listing' } });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const base = outputBase(ctx, 'chunk');
    const listing = await luaListingFor(ctx, base);
    if ('error' in listing) return { ok: false, message: `The bytecode could not be read: ${listing.error}` };
    const primary = await writeOutput(ctx, listing.file, listing.text);
    const warnings = [
      ...modifiedWarning(ctx),
      ctx.format.id === 'luajit-bytecode'
        ? process.platform === 'win32'
          ? 'This is a listing, not decompiled Lua. Use "Decompile With…" and LuaJIT Decompiler v2 for Lua source.'
          : 'This is a listing, not decompiled Lua: the LuaJIT decompiler Decompilator uses runs on Windows only.'
        : 'This is a listing, not decompiled Lua. Use "Decompile With…" and unluac for Lua source.',
    ];
    return { ok: true, primary, warnings, tool: { name: 'Decompilator listing' } };
  }
}
