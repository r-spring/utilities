import * as path from 'node:path';
import { isInside } from './access.js';
import { findResult } from './results.js';
import type { ToolInput } from './schema.js';
import type { AiService } from './service.js';

/**
 * What VS Code shows before a tool call: a progress line, and for every call that
 * reads a file or a result, a question naming it. Plain text; the VS Code adapter
 * escapes it into Markdown.
 */
export interface CallDescription {
  invocation: string;
  confirm?: { title: string; paragraphs: string[] } | undefined;
}

const PROGRAMS = 'external programs (the Java decompilers, ilspycmd, WABT or Ghidra)';

export async function describeCall(svc: AiService, name: string, input: ToolInput): Promise<CallDescription> {
  const def = svc.definition(name);
  if (!def) return { invocation: `Decompilator: ${name}` };
  if (def.confirm === 'none') return { invocation: `Decompilator: ${def.title.toLowerCase()}` };

  if (def.confirm === 'result') {
    const id = typeof input['result'] === 'string' ? input['result'] : '';
    const inner = typeof input['path'] === 'string' && input['path'] ? input['path'] : undefined;
    const source = await sourceOf(svc, id);
    const what = name === 'search' ? 'Search' : name === 'list_files' ? 'List the files of' : 'Read';
    const target = inner && name !== 'list_files' ? `${inner} from ` : '';
    return {
      invocation: `Decompilator: ${def.title.toLowerCase()}${source ? ` (${source.name})` : ''}`,
      confirm: {
        title: `${what} ${target}the decompiled ${source ? source.name : `result ${id}`}?`,
        paragraphs: [
          source ? `Decompilator reads its saved result ${id}, made from:` : `Decompilator reads its saved result ${id}.`,
          ...(source ? [source.path] : []),
          'Nothing is run. The content goes to the model as untrusted data.',
        ],
      },
    };
  }

  // A file on disk, or a file inside a saved result.
  const shown = await fileShown(svc, input);
  const outside = shown.onDisk && !svc.ctx.access.baseDirs.some((b) => isInside(b, shown.abs)) ? ['This file is outside the folders open in this window.'] : [];
  const base = path.basename(shown.abs);
  if (name === 'identify') {
    return {
      invocation: `Decompilator: identifying ${base}`,
      confirm: { title: `Identify ${base}?`, paragraphs: ['Decompilator reads the headers of:', shown.text, 'No decompiler is run.', ...outside] },
    };
  }
  if (name === 'decompile') {
    const deep = input['deep'] === true ? ' It also decompiles the files inside it that are worth it (deep), which can take long.' : '';
    return {
      invocation: `Decompilator: decompiling ${base}`,
      confirm: {
        title: `Decompile ${base}?`,
        paragraphs: [
          'Decompilator decompiles this file and saves the result:',
          shown.text,
          `It may start ${PROGRAMS} on it. Decompilator still asks before each program unless you chose "Always Allow" for it, and asks before downloading a missing tool.${deep}`,
          ...outside,
        ],
      },
    };
  }
  const action = name === 'rename_function' ? 'rename a function in its analysis of' : name === 'decompile_all_functions' ? 'decompile every function of' : 'analyse';
  return {
    invocation: `Decompilator: ${def.title.toLowerCase()} (${base})`,
    confirm: {
      title: `${def.title}: ${base}?`,
      paragraphs: [
        `Decompilator will ${action} this native program with Ghidra, kept open for later questions:`,
        shown.text,
        'The file on disk is never changed.',
        ...outside,
      ],
    },
  };
}

async function sourceOf(svc: AiService, id: string): Promise<{ name: string; path: string } | undefined> {
  if (!id) return undefined;
  try {
    const e = await findResult(svc.ctx.cache, id);
    return { name: e.record.source.name, path: e.record.source.path };
  } catch {
    return undefined;
  }
}

async function fileShown(svc: AiService, input: ToolInput): Promise<{ abs: string; text: string; onDisk: boolean }> {
  const p = typeof input['path'] === 'string' ? input['path'] : undefined;
  if (p !== undefined) {
    const base = svc.ctx.access.baseDirs[0];
    const abs = path.isAbsolute(p) || !base ? path.resolve(p) : path.resolve(base, p);
    return { abs, text: abs, onDisk: true };
  }
  const id = typeof input['result'] === 'string' ? input['result'] : '';
  const file = typeof input['file'] === 'string' ? input['file'] : '';
  const source = await sourceOf(svc, id);
  return {
    abs: file || id,
    text: `${file}, inside the decompiled ${source ? `${source.name} (${source.path})` : `result ${id}`}`,
    onDisk: false,
  };
}
