import * as fs from 'node:fs/promises';
import { constants as fsConstants, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type { Availability, HandlerContext, ToolInfo } from '../types.js';
import { DEFAULT_LIMITS, type ExtractLimits } from '../archive/limits.js';
import { Toolbox, type Lookup, type ResolvedTool } from '../toolchain/toolbox.js';

/** Unpacking limits for this run: the defaults, lowered to what a layered run has left. */
export function budgetLimits(ctx: HandlerContext): Partial<ExtractLimits> {
  if (!ctx.budget) return {};
  return {
    maxTotalBytes: Math.max(0, Math.min(DEFAULT_LIMITS.maxTotalBytes, ctx.budget.bytes)),
    maxEntries: Math.max(0, Math.min(DEFAULT_LIMITS.maxEntries, ctx.budget.files)),
  };
}

/** A handler's availability from the lookups of everything it needs. */
export function availabilityOf(lookups: readonly Lookup[], tool: ToolInfo | undefined): Availability {
  for (const l of lookups) if (!l.found && !l.download) return { available: false, reason: l.reason };
  const downloads = Toolbox.pendingDownloads(lookups);
  return downloads.length > 0 ? { available: true, tool, downloads } : { available: true, tool };
}

export function toolInfo(t: ResolvedTool | undefined, fallbackName: string): ToolInfo {
  return t ? { name: t.name, version: t.version, path: t.path } : { name: fallbackName };
}

/** Calls `onLine` for each complete line of a process's output. */
export function lineSplitter(onLine: (line: string) => void): (text: string) => void {
  let buffered = '';
  return (text: string) => {
    buffered += text;
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? '';
    for (const line of lines) onLine(line);
  };
}

/**
 * Copy the input into the run's temp folder under a plain ASCII name
 * (`input.<ext>`), so hostile file names never reach an external tool's command
 * line. Uses a copy-on-write clone where the file system supports it.
 */
export async function stageInput(ctx: HandlerContext, extension: string): Promise<string> {
  const ext = /^\.[a-z0-9]{1,10}$/i.test(extension) ? extension.toLowerCase() : '';
  const dir = path.join(ctx.tempDir, 'in');
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, `input${ext}`);
  await fs.copyFile(ctx.input.path, target, fsConstants.COPYFILE_FICLONE);
  return target;
}

const LANGUAGES: Record<string, string> = {
  '.java': 'java',
  '.kt': 'kotlin',
  '.smali': 'smali',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.json': 'json',
  '.xml': 'xml',
  '.nuspec': 'xml',
  '.vsixmanifest': 'xml',
  '.html': 'html',
  '.css': 'css',
  '.py': 'python',
  '.mf': 'properties',
  '.md': 'markdown',
};

export function languageFor(file: string): string | undefined {
  return LANGUAGES[path.extname(file).toLowerCase()];
}

/** First file (breadth-first, sorted) under `root` that `match` accepts. Relative, "/" separated. */
export async function findFirst(root: string, match: (rel: string) => boolean, maxVisited = 50_000): Promise<string | undefined> {
  const queue: string[] = [''];
  let visited = 0;
  while (queue.length > 0) {
    const rel = queue.shift() as string;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(path.join(root, ...rel.split('/').filter(Boolean)), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const dirs: string[] = [];
    for (const e of entries) {
      if (++visited > maxVisited) return undefined;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile() && match(childRel)) return childRel;
      if (e.isDirectory()) dirs.push(childRel);
    }
    queue.push(...dirs);
  }
  return undefined;
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** True when the folder has at least one file anywhere inside. */
export async function hasAnyFile(root: string): Promise<boolean> {
  return (await findFirst(root, () => true)) !== undefined;
}

/** The input file's extension for a tool that decides by extension. */
export function extensionForFormat(formatId: string, fallbackName: string): string {
  const byFormat: Record<string, string> = {
    'android-apk': '.apk',
    'android-aab': '.aab',
    dex: '.dex',
    'java-jar': '.jar',
    // Java decompilers recognise archives by the .jar/.zip extension; a WAR is a JAR.
    'java-war': '.jar',
    'java-class': '.class',
  };
  return byFormat[formatId] ?? path.extname(fallbackName);
}
