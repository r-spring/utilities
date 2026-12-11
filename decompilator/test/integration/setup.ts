import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ResultCache } from '../../src/core/cache.js';
import { Dispatcher, type DecompileOutcome } from '../../src/core/dispatcher.js';
import { createDefaultHandlers } from '../../src/core/handlers/index.js';
import { HandlerRegistry } from '../../src/core/registry.js';
import { ToolchainManager } from '../../src/core/toolchain/manager.js';
import { Toolbox, type ToolSettings } from '../../src/core/toolchain/toolbox.js';
import type { CacheEntry } from '../../src/core/cache.js';
import type { HandlerEnvironment, Logger } from '../../src/core/types.js';

/**
 * The core pipeline with real tools, as the extension runs it, minus VS Code.
 *
 * The toolbox sees an empty environment, so nothing installed on the runner (its
 * Java, its .NET) is used: every tool comes from a pinned download, as on a machine
 * with nothing set up. Downloads go to DECOMPILATOR_IT_TOOLCHAIN, which CI caches.
 */

/** The repository (vitest runs from it); handlers find scripts/ here. */
export const REPO = process.cwd();
export const FIXTURES = process.env['DECOMPILATOR_IT_FIXTURES'] ?? path.join(REPO, 'build', 'fixtures');
export const TOOLCHAIN = process.env['DECOMPILATOR_IT_TOOLCHAIN'] ?? path.join(REPO, 'build', 'toolchain');

const log = (level: string) => (message: string) => {
  if (level !== 'trace') console.log(`[${level}] ${message}`);
};
export const logger: Logger = { trace: log('trace'), debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };

export async function pipeline(root: string, settings: ToolSettings = {}): Promise<Dispatcher> {
  const manager = new ToolchainManager(TOOLCHAIN, { logger });
  const toolbox = new Toolbox({
    manager,
    settings: () => settings,
    env: {},
    confirmDownload: (req) => {
      logger.info(`download: ${Toolbox.describeDownloads(req.downloads)} to ${req.purpose}`);
      return Promise.resolve(true);
    },
    logger,
  });
  const env: HandlerEnvironment = { logger, toolbox, resourcesDir: REPO, processTimeoutMs: 20 * 60 * 1000 };
  const registry = new HandlerRegistry();
  for (const h of createDefaultHandlers()) registry.register(h);
  const cache = new ResultCache(path.join(root, 'cache'), { maxBytes: () => 8 * 1024 * 1024 * 1024 });
  return new Dispatcher({ registry, env, cache, tempRoot: root, extensionVersion: 'integration' });
}

export function ok(r: DecompileOutcome): CacheEntry {
  if (r.status !== 'ok') {
    const attempts = r.attempts.map((a) => `${a.handlerId}: ${a.outcome}${a.reason ? ` (${a.reason})` : ''}`).join('\n  ');
    throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}\n  ${attempts}`);
  }
  for (const w of r.entry.record.warnings) logger.warn(`${r.entry.handlerId}: ${w}`);
  return r.entry;
}

/** Every file under `dir` whose name matches, with its text. Keys are "/" separated. */
export async function readTexts(dir: string, match: RegExp): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (rel: string): Promise<void> => {
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(child);
      else if (e.isFile() && match.test(e.name)) out.set(child, await fs.readFile(path.join(dir, ...child.split('/')), 'utf8'));
    }
  };
  await walk('');
  return out;
}

export function allText(files: Map<string, string>): string {
  return [...files.values()].join('\n');
}

/** Markers decompilers leave where they failed. */
export const FAILURE_MARKERS = [
  /\$VF: Couldn't be decompiled/,
  /Exception decompiling/,
  /This method has failed to decompile/,
  /Method decompilation failed/,
  /JADX ERROR/,
  /Code decompiled incorrectly/,
  /Error decoding/,
  /\/\*\s*Error:/,
];

export function failureMarkers(text: string): string[] {
  return FAILURE_MARKERS.filter((m) => m.test(text)).map(String);
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * A WebAssembly module with two exported functions:
 *   add(a: i32, b: i32): i32 and a recursive fib(n: i32): i32.
 */
export function wasmModule(): Uint8Array {
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    // type section: (i32, i32) -> i32 and (i32) -> i32
    0x01, 0x0c, 0x02, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x60, 0x01, 0x7f, 0x01, 0x7f,
    // function section
    0x03, 0x03, 0x02, 0x00, 0x01,
    // export section: "add" -> 0, "fib" -> 1
    0x07, 0x0d, 0x02, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x03, 0x66, 0x69, 0x62, 0x00, 0x01,
    // code section
    0x0a, 0x26, 0x02,
    0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
    0x1c, 0x00, 0x20, 0x00, 0x41, 0x02, 0x48, 0x04, 0x7f, 0x20, 0x00, 0x05, 0x20, 0x00, 0x41, 0x01, 0x6b, 0x10, 0x01, 0x20, 0x00, 0x41,
    0x02, 0x6b, 0x10, 0x01, 0x6a, 0x0b, 0x0b,
  ]);
}
