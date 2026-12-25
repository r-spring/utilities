import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ToolSettings } from '../core/toolchain/toolbox.js';

/** Command line of `dist/mcp.js`, and where it finds the extension's tools and results. */

export const USAGE = `Decompilator MCP server: identify, decompile and read files for an AI agent, over stdio.

Usage: node <extension folder>/dist/mcp.js --allow <folder> [--allow <folder>...] [options]

  --allow <folder>        Files under this folder may be read (repeat for more). Required.
  --toolchain <folder>    Where the downloaded tools are (default: the VS Code extension's).
  --cache <folder>        Where results are saved (default: the VS Code extension's).
  --java, --jadx, --vineflower, --cfr, --ilspycmd, --dotnet, --wabt, --ghidra,
  --seven-zip, --upx, --innounp, --innoextract, --lessmsi, --pycdc <path>
                          Use this copy of a tool (like the decompilator.*.path settings).
  --timeout-minutes <n>   Longest run of one external program (default 30).
  --cache-max-mb <n>      Size limit of saved results (default 2048).
  --verbose               Log more to stderr.
  --version, --help

The server never downloads anything. Install missing tools from VS Code with
"Decompilator: Manage Tools"; both use the same tool folder.`;

export interface CliOptions {
  allow: string[];
  toolchain?: string | undefined;
  cache?: string | undefined;
  tools: ToolSettings;
  timeoutMinutes: number;
  cacheMaxMb: number;
  verbose: boolean;
  help: boolean;
  version: boolean;
}

export class UsageError extends Error {}

/** --<flag> <path> for each tool path setting (decompilator.<tool>.path). */
export const TOOL_FLAGS: Record<string, keyof ToolSettings> = {
  java: 'javaPath',
  jadx: 'jadxPath',
  vineflower: 'vineflowerPath',
  cfr: 'cfrPath',
  ilspycmd: 'ilspycmdPath',
  dotnet: 'dotnetPath',
  wabt: 'wabtPath',
  ghidra: 'ghidraPath',
  'seven-zip': 'sevenZipPath',
  upx: 'upxPath',
  innoextract: 'innoextractPath',
  innounp: 'innounpPath',
  lessmsi: 'lessmsiPath',
  pycdc: 'pycdcPath',
};

export function parseArgs(argv: readonly string[]): CliOptions {
  const o: CliOptions = { allow: [], tools: {}, timeoutMinutes: 30, cacheMaxMb: 2048, verbose: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const eq = arg.indexOf('=');
    const flag = arg.startsWith('--') ? (eq > 0 ? arg.slice(2, eq) : arg.slice(2)) : '';
    const value = (): string => {
      if (eq > 0) return arg.slice(eq + 1);
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`--${flag} needs a value.`);
      return v;
    };
    const number = (min: number): number => {
      const v = value();
      const n = Number(v);
      if (!Number.isFinite(n) || n < min) throw new UsageError(`--${flag} must be a number of at least ${min}, not "${v}".`);
      return n;
    };
    switch (flag) {
      case 'allow':
        o.allow.push(value());
        break;
      case 'toolchain':
        o.toolchain = value();
        break;
      case 'cache':
        o.cache = value();
        break;
      case 'timeout-minutes':
        o.timeoutMinutes = number(1);
        break;
      case 'cache-max-mb':
        o.cacheMaxMb = number(50);
        break;
      case 'verbose':
        o.verbose = true;
        break;
      case 'help':
        o.help = true;
        break;
      case 'version':
        o.version = true;
        break;
      default: {
        const key = TOOL_FLAGS[flag];
        if (!key) throw new UsageError(flag ? `Unknown option --${flag}.` : `Unexpected argument "${arg}".`);
        o.tools[key] = value();
      }
    }
  }
  return o;
}

export const EXTENSION_ID = 'r-spring.decompilator';

/** Folder of user data per editor, by the name of the folder its extensions live in. */
const PRODUCTS: Record<string, string[]> = {
  '.vscode': ['Code'],
  '.vscode-insiders': ['Code - Insiders'],
  '.vscode-oss': ['VSCodium', 'Code - OSS'],
  '.vscode-exploration': ['Code - Exploration'],
  '.cursor': ['Cursor'],
  '.windsurf': ['Windsurf'],
};
const DEFAULT_PRODUCTS = ['Code', 'Code - Insiders', 'VSCodium', 'Cursor', 'Windsurf'];

export interface StorageOptions {
  /** The folder of the running script (`<extension>/dist`). */
  scriptDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  exists?: ((p: string) => boolean) | undefined;
}

/** The folder where an editor keeps its user data (settings, global storage). */
export function userDataBase(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === 'win32') return env['APPDATA'] || path.join(home, 'AppData', 'Roaming');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  return env['XDG_CONFIG_HOME'] || path.join(home, '.config');
}

/**
 * The extension's global storage (where VS Code keeps its `toolchain` and `cache`),
 * worked out from where this script is installed, with the reason, for the log.
 */
export function extensionStorage(o: StorageOptions): { dir: string; why: string } {
  const exists = o.exists ?? ((p: string) => fs.existsSync(p));
  const extDir = path.dirname(o.scriptDir);
  const extsDir = path.dirname(extDir);
  const editorDir = path.dirname(extsDir);
  const inExtensions = path.basename(extsDir) === 'extensions' && path.basename(extDir).toLowerCase().startsWith(`${EXTENSION_ID}-`);
  const storageIn = (userDir: string): string => path.join(userDir, 'User', 'globalStorage', EXTENSION_ID);

  if (inExtensions) {
    const editorName = path.basename(editorDir);
    // Portable VS Code: <app>/data/extensions and <app>/data/user-data.
    if (editorName === 'data' && exists(path.join(editorDir, 'user-data'))) {
      return { dir: storageIn(path.join(editorDir, 'user-data')), why: 'portable VS Code next to this extension' };
    }
    // A remote host (SSH, WSL, containers): <server>/extensions and <server>/data.
    if (/^\.(vscode|cursor|windsurf)-server/.test(editorName) || editorName === '.vscode-remote') {
      return { dir: storageIn(path.join(editorDir, 'data')), why: `the remote server folder ${editorName}` };
    }
    const products = PRODUCTS[editorName];
    if (products) {
      const base = userDataBase(o.platform, o.env, o.home);
      const found = products.find((p) => exists(storageIn(path.join(base, p))));
      const product = found ?? (products[0] as string);
      return { dir: storageIn(path.join(base, product)), why: `the ${product} user folder (extension installed in ${editorName})` };
    }
  }
  const base = userDataBase(o.platform, o.env, o.home);
  const found = DEFAULT_PRODUCTS.find((p) => exists(storageIn(path.join(base, p))));
  const product = found ?? 'Code';
  return { dir: storageIn(path.join(base, product)), why: found ? `the ${product} user folder, where the extension has saved data` : 'the VS Code user folder (default)' };
}

export interface Locations {
  toolchainDir: string;
  cacheDir: string;
  /** Plain words for the log and tool_status. */
  notes: string[];
}

export function locations(cli: CliOptions, o: StorageOptions): Locations {
  const storage = extensionStorage(o);
  const fromEnv = o.env['DECOMPILATOR_TOOLCHAIN_DIR']?.trim();
  const toolchainDir = cli.toolchain ? path.resolve(cli.toolchain) : fromEnv ? path.resolve(fromEnv) : path.join(storage.dir, 'toolchain');
  const cacheDir = cli.cache ? path.resolve(cli.cache) : path.join(storage.dir, 'cache');
  const why = (flag: boolean, env: boolean): string => (flag ? 'from the command line' : env ? 'from DECOMPILATOR_TOOLCHAIN_DIR' : `in ${storage.why}`);
  return {
    toolchainDir,
    cacheDir,
    notes: [`Tools: ${toolchainDir} (${why(Boolean(cli.toolchain), Boolean(fromEnv))}).`, `Saved results: ${cacheDir} (${why(Boolean(cli.cache), false)}).`],
  };
}

export function defaultStorageOptions(scriptDir: string): StorageOptions {
  return { scriptDir, env: process.env, platform: process.platform, home: os.homedir() };
}

export interface ServerArgsOptions {
  /** dist/mcp.js of the installed extension. */
  script: string;
  allow: readonly string[];
  toolchain?: string | undefined;
  cache?: string | undefined;
  tools?: ToolSettings | undefined;
  timeoutMinutes?: number | undefined;
  cacheMaxMb?: number | undefined;
}

/** The command line that starts the server with these options: the reverse of parseArgs. */
export function serverArgs(o: ServerArgsOptions): string[] {
  const args = [o.script];
  for (const dir of o.allow) args.push('--allow', dir);
  if (o.toolchain) args.push('--toolchain', o.toolchain);
  if (o.cache) args.push('--cache', o.cache);
  for (const [flag, key] of Object.entries(TOOL_FLAGS)) {
    const v = o.tools?.[key]?.trim();
    if (v) args.push(`--${flag}`, v);
  }
  if (o.timeoutMinutes !== undefined && o.timeoutMinutes !== 30) args.push('--timeout-minutes', String(o.timeoutMinutes));
  if (o.cacheMaxMb !== undefined && o.cacheMaxMb !== 2048) args.push('--cache-max-mb', String(o.cacheMaxMb));
  return args;
}

export type SetupTarget = 'claude' | 'codex' | 'json';

/**
 * A word for a command line: bare when safe, else in double quotes, which sh, PowerShell
 * and cmd all read the same way for a path (backslashes stay as they are). A word with
 * `$`, a backtick or a double quote goes in single quotes (sh and PowerShell).
 */
export function shellWord(s: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(s)) return s;
  if (/[$`"]/.test(s)) return `'${s.replace(/'/g, "'\\''")}'`;
  return `"${s}"`;
}

/**
 * What to paste to add the server to an agent: a `claude mcp add` or `codex mcp add`
 * line, or the JSON entry most MCP clients read ("mcpServers").
 */
export function setupCommand(target: SetupTarget, args: readonly string[], command = 'node'): string {
  if (target === 'json') return JSON.stringify({ mcpServers: { decompilator: { command, args: [...args] } } }, null, 2);
  const words = [command, ...args].map(shellWord).join(' ');
  return target === 'claude' ? `claude mcp add decompilator -- ${words}` : `codex mcp add decompilator -- ${words}`;
}