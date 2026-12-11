import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { UserError } from '../types.js';
import { formatBytes } from '../util/bytes.js';
import { parseHbc, SUPPORTED_HERMES_VERSIONS, type HbcFile } from '../mobile/hermes/hbc.js';
import { decodeFunction, formatFunction, functionLabel, functionName, opTable, type Instruction } from '../mobile/hermes/disasm.js';
import { bundleStructure } from '../mobile/hermes/modules.js';

/**
 * Hermes bytecode (React Native with Hermes, or any .hbc): a full disassembly with
 * function names, strings, literals and jump labels, split by the bundle's modules.
 * Built in, for bytecode versions 59 to 99.
 */

const MAX_INPUT = 512 * 1024 * 1024;
/** Text written at most, so a huge bundle cannot fill the disk. */
const MAX_OUTPUT = 1024 * 1024 * 1024;

/** Which Hermes and React Native releases write each bytecode version. */
export const HERMES_RELEASES: Readonly<Record<number, string>> = {
  59: 'Hermes 0.1.0',
  60: 'Hermes 0.1.1',
  62: 'Hermes 0.2',
  71: 'Hermes 0.3',
  74: 'Hermes 0.4 to 0.6',
  76: 'Hermes 0.7 (React Native 0.64)',
  83: 'Hermes 0.8.0',
  84: 'Hermes 0.8.1 to 0.11 (React Native 0.65 to 0.68)',
  85: 'React Native 0.69',
  89: 'Hermes 0.12, React Native 0.70',
  90: 'React Native 0.71',
  94: 'React Native 0.72',
  96: 'Hermes 0.13 and later, React Native 0.73 and later',
  98: 'Hermes V1 (250829098)',
  99: 'Hermes V1 (260318099)',
};

export class HermesHandler implements Handler {
  readonly id = 'mobile-hermes';
  readonly displayName = 'Hermes bytecode disassembler (React Native; built in)';
  readonly formats = ['hermes-bytecode'];
  readonly priority = 60;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    if (ctx.input.size > MAX_INPUT) throw new UserError(`The bytecode file is ${formatBytes(ctx.input.size)}; Decompilator reads files up to ${formatBytes(MAX_INPUT)}.`);
    ctx.progress.report({ message: 'reading the bytecode…' });
    const file = parseHbc(await fs.readFile(ctx.input.path));
    const ops = opTable(file);
    const warnings: string[] = [];

    ctx.progress.report({ message: `decoding ${file.functions.length.toLocaleString('en-US')} functions…` });
    const decoded = new Map<number, Instruction[]>();
    let undecodable = 0;
    for (const fn of file.functions) {
      if (ctx.signal.aborted) throw new UserError('Cancelled.');
      const r = decodeFunction(file, fn, ops);
      decoded.set(fn.index, r.insts);
      if (r.error) undecodable++;
    }
    if (undecodable > 0) warnings.push(`${undecodable} function(s) contain bytes that are not valid instructions for bytecode version ${file.version}; their listing stops there.`);
    const structure = bundleStructure(file, ops, decoded);

    // Group functions by module; everything else goes to the global file.
    const groups = new Map<number | 'global', number[]>();
    for (const fn of file.functions) {
      const m = structure.moduleOf.get(fn.index);
      const key = m === undefined ? 'global' : m;
      const list = groups.get(key);
      if (list) list.push(fn.index);
      else groups.set(key, [fn.index]);
    }
    const moduleFile = (id: number): string => `modules/${String(id).padStart(5, '0')}.hasm`;
    const globalFile = structure.modules.length > 0 ? 'global.hasm' : 'disassembly.hasm';

    let written = 0;
    let truncated = 0;
    const writeGroup = async (rel: string, title: string[], fns: readonly number[]): Promise<void> => {
      const lines = [...title, ''];
      for (const i of fns) {
        const fn = file.functions[i];
        if (!fn) continue;
        if (written > MAX_OUTPUT) {
          truncated++;
          continue;
        }
        const text = formatFunction(file, fn, ops, { module: structure.moduleOf.get(i) });
        for (const l of text) written += l.length + 1;
        lines.push(...text);
      }
      const abs = path.join(ctx.outDir, ...rel.split('/'));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, lines.join('\n'), 'utf8');
    };

    ctx.progress.report({ message: 'writing the disassembly…' });
    const header = (what: string): string[] => [`; ${ctx.input.name}: Hermes bytecode version ${file.version}`, `; ${what}`];
    await writeGroup(globalFile, header(structure.modules.length > 0 ? 'The bundle\'s global code and functions outside the modules.' : 'Every function.'), groups.get('global') ?? []);
    let done = 0;
    for (const m of structure.modules) {
      if (ctx.signal.aborted) throw new UserError('Cancelled.');
      if (++done % 200 === 0) ctx.progress.report({ message: `writing module ${done.toLocaleString('en-US')} of ${structure.modules.length.toLocaleString('en-US')}…` });
      const deps = m.deps.length > 0 ? `; depends on modules ${m.deps.join(', ')}` : '; no dependencies';
      await writeGroup(moduleFile(m.id), [...header(`Module ${m.id}${m.path ? ` (${m.path})` : ''}: factory ${functionLabel(file, m.functionIndex)}`), deps], groups.get(m.id) ?? []);
    }
    if (truncated > 0) warnings.push(`The listing stopped after ${formatBytes(MAX_OUTPUT)} of text; ${truncated} function(s) were left out.`);

    await fs.writeFile(path.join(ctx.outDir, 'strings.txt'), file.strings.map((s, i) => `${i}\t${JSON.stringify(s)}`).join('\n') + '\n', 'utf8');
    await fs.writeFile(
      path.join(ctx.outDir, 'functions.tsv'),
      [
        'index\tname\tmodule\toffset\tbytes\tparams\tflags',
        ...file.functions.map((f) =>
          [f.index, functionName(file, f), structure.moduleOf.get(f.index) ?? '', `0x${f.offset.toString(16)}`, f.size, f.paramCount, [f.strict ? 'strict' : '', f.hasExceptionHandler ? 'try' : '', f.kind === 1 ? 'generator' : f.kind === 2 ? 'async' : ''].filter(Boolean).join(',')].join('\t'),
        ),
      ].join('\n') + '\n',
      'utf8',
    );
    if (structure.modules.length > 0) {
      await fs.writeFile(
        path.join(ctx.outDir, 'modules.tsv'),
        ['module\tfactory\tdependencies\tfunctions\tpath\tfile', ...structure.modules.map((m) => [m.id, functionLabel(file, m.functionIndex), m.deps.join(' '), groups.get(m.id)?.length ?? 0, m.path ?? '', moduleFile(m.id)].join('\t'))].join('\n') + '\n',
        'utf8',
      );
    }

    await fs.writeFile(path.join(ctx.outDir, 'index.md'), report(ctx.input.name, file, structure, groups, moduleFile, globalFile, warnings), 'utf8');
    return { ok: true, primary: 'index.md', language: 'markdown', warnings };
  }
}

function report(
  name: string,
  file: HbcFile,
  s: ReturnType<typeof bundleStructure>,
  groups: Map<number | 'global', number[]>,
  moduleFile: (id: number) => string,
  globalFile: string,
  warnings: string[],
): string {
  const md: string[] = [
    `# ${name}`,
    '',
    `Hermes bytecode version ${file.version} (${HERMES_RELEASES[file.version] ?? 'unknown release'}).`,
    '',
    `- Functions: ${file.functions.length.toLocaleString('en-US')}; strings: ${file.strings.length.toLocaleString('en-US')}; size: ${formatBytes(file.bytes.length)}`,
    s.source === 'metro'
      ? `- Modules: ${s.modules.length.toLocaleString('en-US')} (React Native / Metro)${s.entries.length > 0 ? `; started with module ${s.entries.join(', ')}` : ''}`
      : s.source === 'commonjs'
        ? `- Modules: ${s.modules.length.toLocaleString('en-US')} (Hermes CommonJS table)`
        : '- Modules: none found (not a Metro bundle, or registered in a way Decompilator does not follow)',
    `- Global code: ${functionLabel(file, file.globalCodeIndex)}`,
    `- Source hash: ${file.sourceHash}`,
    '',
    '## Files',
    '',
    `- [${globalFile}](${globalFile}): ${s.modules.length > 0 ? 'the global code (start-up, polyfills, module registration)' : 'every function'}`,
    s.modules.length > 0 ? '- modules/: one file per module, with every function nested in its factory' : '',
    '- strings.txt: every string, by id; functions.tsv: every function; ' + (s.modules.length > 0 ? 'modules.tsv: every module and its dependencies' : ''),
    '',
    '## What this is',
    '',
    'Hermes compiles JavaScript ahead of time into bytecode for its own virtual machine. These files are a complete disassembly: each instruction with its registers, the strings, functions and literal values it uses written in place, and jumps and switch cases as labels.',
    '',
    'There is no JavaScript here: no tool turns Hermes bytecode back into readable JavaScript reliably and without extra setup (hermes-dec, the most complete, is a Python program under the AGPL). Variable names are gone after compiling; property names, strings and function names (where the source had them) survive and are shown.',
    '',
  ].filter((l, i, all) => l !== '' || all[i - 1] !== '');
  if (s.modules.length > 0) {
    md.push('## Modules', '', '| Module | Factory | Dependencies | Functions | File |', '|---|---|---|---|---|');
    for (const m of s.modules.slice(0, 3000)) {
      md.push(`| ${m.id}${m.path ? ` (${m.path.replace(/\|/g, '\\|')})` : ''} | ${functionLabel(file, m.functionIndex).replace(/\|/g, '\\|')} | ${m.deps.length} | ${groups.get(m.id)?.length ?? 0} | [${moduleFile(m.id)}](${moduleFile(m.id)}) |`);
    }
    if (s.modules.length > 3000) md.push('', `${s.modules.length - 3000} more modules are listed in modules.tsv.`);
    md.push('');
  }
  if (warnings.length > 0) md.push('## Warnings', '', ...warnings.map((w) => `- ${w}`), '');
  md.push(`Bytecode versions this disassembler reads: ${SUPPORTED_HERMES_VERSIONS.join(', ')}.`, '');
  return md.join('\n');
}
