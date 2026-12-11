import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome } from '../types.js';
import { describeRunFailure } from '../process/run.js';
import { BYTECODE_TOOLS, lookupManagedTool } from '../toolchain/bytecodeTools.js';
import { analyzeEvm, evmListing, readEvmInput, type EvmAnalysis } from '../bytecode/evm.js';
import { toHex } from '../bytecode/keccak.js';
import { availabilityOf, toolInfo } from './common.js';
import { nonEmptyFile, outputBase, readInput, runTool, tailText, writeOutput } from './bytecodeCommon.js';

/**
 * Ethereum (EVM) bytecode.
 *
 * - heimdall (MIT) decompiles the runtime code to Solidity-like code and an ABI, on
 *   Linux and macOS (it publishes no Windows build).
 * - The built-in listing (disassembly, constructor/runtime split, metadata, the
 *   dispatcher's function selectors named from a bundled list) is always written,
 *   and is the result on its own when heimdall is missing or fails.
 */

interface Written {
  analysis: EvmAnalysis;
  listing: string;
  runtimeHex?: string | undefined;
}

async function writeListing(ctx: HandlerContext, base: string): Promise<Written> {
  const analysis = analyzeEvm(readEvmInput(await readInput(ctx, 16 * 1024 * 1024)));
  const listing = await writeOutput(ctx, `${base}.disassembly.txt`, evmListing(analysis, { fileName: ctx.input.name }));
  const runtimeHex = analysis.kind === 'creation' ? await writeOutput(ctx, `${base}.runtime.hex`, `0x${toHex(analysis.runtime)}\n`) : undefined;
  return { analysis, listing, runtimeHex };
}

function notes(a: EvmAnalysis): string[] {
  const out: string[] = [];
  if (a.kind === 'creation') out.push('This is creation code: the constructor and the runtime code are listed separately, and the runtime code is saved as hex next to the listing.');
  if (a.eof) out.push('This looks like an EOF container (0xEF00), which the tools here do not read; the listing decodes it as legacy code.');
  return out;
}

// ---------------------------------------------------------------------------
// heimdall
// ---------------------------------------------------------------------------

/** heimdall gives each function 10 s of symbolic execution; cap the whole run. */
const HEIMDALL_TIMEOUT_MS = 10 * 60 * 1000;

export class EvmHeimdallHandler implements Handler {
  readonly id = 'evm-heimdall';
  readonly displayName = 'heimdall (EVM decompiler)';
  readonly formats = ['evm-bytecode'];
  readonly priority = 100;
  readonly externalTool = { id: 'heimdall', name: 'heimdall' };

  async available(env: HandlerEnvironment): Promise<Availability> {
    const l = await lookupManagedTool(env.toolbox, BYTECODE_TOOLS.heimdall);
    return availabilityOf([l], l.found ? toolInfo(l.tool, 'heimdall') : { name: 'heimdall', version: l.download?.version });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    if (ctx.format.details['eof'] === true) return { ok: false, message: 'heimdall reads legacy EVM bytecode; this is an EOF container.' };
    const [exe] = await ctx.env.toolbox.ensure([await lookupManagedTool(ctx.env.toolbox, BYTECODE_TOOLS.heimdall)], {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `decompile "${ctx.input.name}" with heimdall`,
    });
    if (!exe) return { ok: false, message: 'heimdall could not be set up.' };
    const tool = toolInfo(exe, 'heimdall');
    const base = outputBase(ctx, 'contract');
    const { analysis, listing } = await writeListing(ctx, base);
    const warnings = notes(analysis);

    // heimdall reads a file of hex text. It decompiles the runtime code, so a creation
    // code's runtime part is given to it on its own.
    const inDir = path.join(ctx.tempDir, 'in');
    const outDir = path.join(ctx.tempDir, 'out');
    const home = path.join(ctx.tempDir, 'home');
    await Promise.all([fs.mkdir(inDir, { recursive: true }), fs.mkdir(outDir, { recursive: true }), fs.mkdir(home, { recursive: true })]);
    const staged = path.join(inDir, 'runtime.hex');
    await fs.writeFile(staged, toHex(analysis.runtime));

    ctx.progress.report({ message: 'heimdall: decompiling…' });
    // -d: never prompt; --skip-resolving: do not look selectors up online. heimdall keeps
    // its settings and cache under the home folder, here a throw-away one.
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, NO_COLOR: '1' };
    const r = await runTool(ctx, exe.path, ['decompile', staged, '-d', '--skip-resolving', '--include-sol', '-o', outDir], {
      name: 'heimdall',
      timeoutMs: HEIMDALL_TIMEOUT_MS,
      env,
    });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };

    const sol = path.join(outDir, 'decompiled.sol');
    const abi = path.join(outDir, 'abi.json');
    if (await nonEmptyFile(abi)) await fs.copyFile(abi, path.join(ctx.outDir, `${base}.abi.json`));
    if (r.ok && (await nonEmptyFile(sol))) {
      const code = await fs.readFile(sol, 'utf8');
      await writeOutput(ctx, `${base}.sol`, `${solHeader(analysis)}${code}`);
      warnings.push(
        'heimdall rebuilds the logic from the bytecode: names of functions, variables and events are not in the bytecode, so they are invented (functions are named by selector; known selectors are listed at the top).',
      );
      // No language id: VS Code has no built-in Solidity, and an unknown id stops the file
      // from opening. A Solidity extension, if installed, picks ".sol" up by itself.
      return { ok: true, primary: `${base}.sol`, warnings, tool };
    }
    const why = r.ok ? 'heimdall wrote no code' : describeRunFailure(r, 'heimdall', ctx.env.processTimeoutMs).split('\n')[0];
    const detail = tailText(r);
    warnings.unshift(`heimdall could not decompile this file (${why}${detail ? `: ${detail}` : ''}), so the disassembly is shown instead.`);
    return { ok: true, primary: listing, warnings, tool };
  }
}

/** Comment lines naming the known selectors, so the invented function names can be read. */
function solHeader(a: EvmAnalysis): string {
  const known = a.selectors.filter((s) => s.signatures.length > 0);
  const lines = ['// Decompiled by heimdall for Decompilator. This is a reconstruction, not the original source.'];
  if (a.metadata?.compiler) lines.push(`// Compiled with ${a.metadata.compiler} (from the bytecode's metadata).`);
  if (known.length > 0) {
    lines.push('// Known selectors (from the list bundled with Decompilator):');
    for (const s of known) lines.push(`//   0x${s.selector} = ${s.signatures.join(' or ')}`);
  }
  return `${lines.join('\n')}\n\n`;
}

// ---------------------------------------------------------------------------
// Listing only (in-process)
// ---------------------------------------------------------------------------

export class EvmListingHandler implements Handler {
  readonly id = 'evm-listing';
  readonly displayName = 'EVM disassembly and function table (built in)';
  readonly formats = ['evm-bytecode'];
  /** Below heimdall: used when it is missing, declined or fails. */
  readonly priority = 10;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true, tool: { name: 'Decompilator listing' } });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const base = outputBase(ctx, 'contract');
    const { analysis, listing } = await writeListing(ctx, base);
    const heimdall = await lookupManagedTool(ctx.env.toolbox, BYTECODE_TOOLS.heimdall);
    const warnings = [
      ...notes(analysis),
      heimdall.found || heimdall.download
        ? 'This is a disassembly, not decompiled code. Use "Decompile With…" and heimdall for Solidity-like code.'
        : `This is a disassembly, not decompiled code: heimdall, the EVM decompiler Decompilator uses, has no build for ${ctx.env.toolbox.platform}.`,
    ];
    return { ok: true, primary: listing, warnings, tool: { name: 'Decompilator listing' } };
  }
}
