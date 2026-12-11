import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { UserError, errorMessage } from '../types.js';

/**
 * Which files an agent may point the tools at.
 *
 * - The MCP server uses `RootsPolicy`: only files whose real path (links resolved) is
 *   inside one of the `--allow` folders, and only results made from such files.
 * - VS Code uses `PromptPolicy`: any file on disk, because VS Code asks the user before
 *   each call and names the file in the question.
 */
export interface AccessPolicy {
  /** Plain words for messages, e.g. `files under "/work/samples"`. */
  describe(): string;
  /** Folders relative paths are resolved against, first one first. */
  readonly baseDirs: readonly string[];
  /** The real path of a file the model named. Throws an AiError the model can read when it may not be used. */
  resolveSource(input: string): Promise<string>;
  /** Whether a saved result made from this file may be shown. */
  allowsSource(sourcePath: string): Promise<boolean>;
}

/** An error whose message is written for the model (and the user) and is returned as the tool result. */
export class AiError extends UserError {
  constructor(message: string) {
    super(message);
    this.name = 'AiError';
  }
}

const caseInsensitive = (platform: NodeJS.Platform): boolean => platform === 'win32' || platform === 'darwin';

/** True when `target` is `root` or below it. Both must be absolute and normalised. */
export function isInside(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const fold = (s: string): string => (caseInsensitive(platform) ? s.toLowerCase() : s);
  const rel = p.relative(fold(root), fold(target));
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

/** Check the shape of a path a model sent before touching the disk. */
function checkPathText(input: string): void {
  if (input.trim() === '') throw new AiError('The path is empty.');
  if (input.includes('\0')) throw new AiError('The path contains a NUL character.');
  if (/^\\\\[?.]\\/.test(input)) throw new AiError('Device paths (\\\\?\\ or \\\\.\\) are not accepted; give a normal file path.');
}

async function realFile(abs: string, shown: string): Promise<string> {
  let real: string;
  try {
    real = await fs.realpath(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new AiError(code === 'ENOENT' || code === 'ENOTDIR' ? `There is no file at ${JSON.stringify(shown)}.` : `Cannot open ${JSON.stringify(shown)}: ${errorMessage(err)}`);
  }
  const st = await fs.stat(real);
  if (st.isDirectory()) throw new AiError(`${JSON.stringify(shown)} is a folder. Decompilator works on single files; pick a file inside it.`);
  if (!st.isFile()) throw new AiError(`${JSON.stringify(shown)} is not a regular file.`);
  return real;
}

export class RootsPolicy implements AccessPolicy {
  private constructor(
    private readonly roots: readonly string[],
    private readonly platform: NodeJS.Platform,
  ) {}

  /** Roots must exist; each is stored as its real path. */
  static async create(roots: readonly string[], platform: NodeJS.Platform = process.platform): Promise<RootsPolicy> {
    if (roots.length === 0) throw new UserError('Give at least one folder with --allow <folder>.');
    const real: string[] = [];
    for (const r of roots) {
      let p: string;
      try {
        p = await fs.realpath(path.resolve(r));
      } catch (err) {
        throw new UserError(`The --allow folder ${JSON.stringify(r)} cannot be used: ${errorMessage(err)}`);
      }
      if (!(await fs.stat(p)).isDirectory()) throw new UserError(`The --allow path ${JSON.stringify(r)} is not a folder.`);
      if (!real.includes(p)) real.push(p);
    }
    return new RootsPolicy(real, platform);
  }

  get baseDirs(): readonly string[] {
    return this.roots;
  }

  describe(): string {
    return `files under ${this.roots.map((r) => JSON.stringify(r)).join(', ')}`;
  }

  async resolveSource(input: string): Promise<string> {
    checkPathText(input);
    const abs = path.isAbsolute(input) ? path.resolve(input) : path.resolve(this.roots[0] ?? '.', input);
    // A path outside the roots gets the same answer whether or not it exists, so a
    // probe cannot tell which files exist elsewhere.
    if (!this.roots.some((r) => isInside(r, abs, this.platform)) && !(await this.insideAfterLinks(abs))) {
      throw this.outside(input);
    }
    const real = await realFile(abs, input);
    if (!this.roots.some((r) => isInside(r, real, this.platform))) throw this.outside(input);
    return real;
  }

  /** A path written outside the roots may still lead inside through a link in a root's own path. */
  private async insideAfterLinks(abs: string): Promise<boolean> {
    try {
      const real = await fs.realpath(abs);
      return this.roots.some((r) => isInside(r, real, this.platform));
    } catch {
      return false;
    }
  }

  async allowsSource(sourcePath: string): Promise<boolean> {
    const abs = path.resolve(sourcePath);
    let real = abs;
    try {
      real = await fs.realpath(abs);
    } catch {
      // The source is gone; judge by the path recorded with the result.
    }
    return this.roots.some((r) => isInside(r, real, this.platform));
  }

  private outside(input: string): AiError {
    return new AiError(
      `${JSON.stringify(input)} is outside the folders this server may read (${this.roots.map((r) => JSON.stringify(r)).join(', ')}). ` +
        'Restart the server with another --allow <folder> to add one.',
    );
  }
}

/** VS Code: any file; VS Code asks the user before each call and names the file. */
export class PromptPolicy implements AccessPolicy {
  constructor(private readonly bases: () => readonly string[]) {}

  get baseDirs(): readonly string[] {
    return this.bases();
  }

  describe(): string {
    return 'any file the user agrees to, one call at a time';
  }

  async resolveSource(input: string): Promise<string> {
    checkPathText(input);
    let abs: string;
    if (path.isAbsolute(input)) abs = path.resolve(input);
    else {
      const base = this.bases()[0];
      if (!base) throw new AiError(`${JSON.stringify(input)} is a relative path and no folder is open; give an absolute path.`);
      abs = path.resolve(base, input);
    }
    return realFile(abs, input);
  }

  allowsSource(_sourcePath: string): Promise<boolean> {
    return Promise.resolve(true);
  }
}
