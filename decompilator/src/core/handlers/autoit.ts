import type { Availability, ChildHint, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { safeAsciiName } from '../archive/safePath.js';
import { SCRIPT_TOKENS, findAu3, readAu3, scriptText, type Au3Archive, type Au3Entry } from '../bytecode/autoit.js';
import { readInput, writeOutput } from './bytecodeCommon.js';

/**
 * Compiled AutoIt scripts, recovered in-process (a TypeScript port of autoit-ripper,
 * MIT): the script itself, and every file the script embeds with FileInstall, which
 * are offered for decompiling in turn.
 */

const TOOL = { name: 'Decompilator AutoIt extractor (autoit-ripper port)' };

const baseName = (p: string): string => p.split(/[\\/]/).pop() ?? p;

function uniqueName(wanted: string, used: Set<string>): string {
  let name = wanted;
  const dot = wanted.lastIndexOf('.');
  const stem = dot > 0 ? wanted.slice(0, dot) : wanted;
  const ext = dot > 0 ? wanted.slice(dot) : '';
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${stem}-${i}${ext}`;
  used.add(name.toLowerCase());
  return name;
}

const when = (d: Date | undefined): string => (d ? d.toISOString().replace('T', ' ').slice(0, 19) : '-');

function listing(fileName: string, archive: Au3Archive, written: Map<Au3Entry, string>): string {
  const out: string[] = [];
  out.push(`; Compiled AutoIt script: ${fileName}, written by Decompilator`);
  out.push(`; AU3 archive ${archive.version} (${archive.version === 'EA05' ? 'AutoIt 3.2.0 to 3.2.5' : 'AutoIt 3.2.6 or later'}) at byte ${archive.offset}`);
  out.push(';');
  out.push('; Entries (type, original path, sizes, created, modified):');
  for (const e of archive.entries) {
    const file = written.get(e);
    out.push(`;   ${e.kind === 'file' ? 'FileInstall' : e.type}`);
    if (e.kind === 'file') out.push(`;     source path when compiled: ${e.type}`);
    if (e.name) out.push(`;     ${e.kind === 'script' ? 'script path when compiled' : 'name'}: ${e.name}`);
    if (e.kind !== 'marker') out.push(`;     ${e.size} bytes${e.compressed ? `, ${e.storedSize} compressed` : ''}; created ${when(e.created)}, modified ${when(e.modified)}`);
    if (file) out.push(`;     -> ${file}`);
    if (e.error) out.push(`;     not recovered: ${e.error}`);
  }
  if (archive.problems.length) {
    out.push(';', '; Problems:');
    for (const p of archive.problems) out.push(`;   ${p}`);
  }
  return out.join('\r\n') + '\r\n';
}

export class AutoitHandler implements Handler {
  readonly id = 'autoit-ripper';
  readonly displayName = 'AutoIt script extractor (built in)';
  readonly formats = ['autoit-script'];
  readonly priority = 100;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true, tool: TOOL });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const bytes = await readInput(ctx);
    const at = findAu3(bytes)[0];
    if (!at) return { ok: false, message: 'No AutoIt archive ("AU3!EA05" or "AU3!EA06") was found in the file.', tool: TOOL };
    ctx.progress.report({ message: 'AutoIt: decrypting the script…' });
    const archive = readAu3(bytes, at);

    const used = new Set<string>();
    const written = new Map<Au3Entry, string>();
    const warnings: string[] = [];
    let primary: string | undefined;
    const children: ChildHint[] = [];
    for (const e of archive.entries) {
      if (!e.data) continue;
      if (e.kind === 'script') {
        const original = baseName(e.name);
        const wanted = /\.au3$/i.test(original) ? safeAsciiName(original, 'script.au3') : 'script.au3';
        const name = uniqueName(wanted, used);
        const { text, problems } = scriptText(e);
        written.set(e, await writeOutput(ctx, name, text));
        primary ??= name;
        warnings.push(...problems);
        if (e.type === SCRIPT_TOKENS) {
          warnings.push('AutoIt compiles a script to tokens: comments, blank lines and the original layout are not stored, and #include files are merged in. The code, names and strings are the original ones.');
        }
      } else if (e.kind === 'file') {
        const rel = `files/${uniqueName(safeAsciiName(baseName(e.type), 'file.bin'), used)}`;
        written.set(e, await writeOutput(ctx, rel, e.data));
        children.push({ path: rel, note: `embedded with FileInstall from ${e.type}` });
      }
    }
    const listingFile = await writeOutput(ctx, `${safeAsciiName(baseName(ctx.input.name), 'program')}.autoit.txt`, listing(ctx.input.name, archive, written));
    warnings.push(...archive.problems.map((p) => `AU3 archive: ${p}`));
    if (!primary) {
      warnings.unshift('The script itself could not be recovered; the listing shows what the archive holds.');
      primary = listingFile;
    }
    return {
      ok: true,
      primary,
      warnings,
      tool: TOOL,
      ...(children.length ? { children: { files: children, scan: ['files'] } } : {}),
    };
  }
}
