import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ResultCache } from '../../src/core/cache.js';
import { Dispatcher, type ConfirmAnswer, type ConfirmRequest } from '../../src/core/dispatcher.js';
import { HandlerRegistry } from '../../src/core/registry.js';
import { Toolbox, type ConfirmDownload, type ToolSettings } from '../../src/core/toolchain/toolbox.js';
import type { ToolchainManager } from '../../src/core/toolchain/manager.js';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome } from '../../src/core/types.js';
import { nullLogger } from '../../src/core/types.js';

export interface FakeHandler extends Handler {
  runs: HandlerContext[];
}

export function fakeHandler(
  id: string,
  formats: string[],
  priority: number,
  opts: { available?: Availability; external?: boolean; run?: (ctx: HandlerContext) => Promise<HandlerOutcome> } = {},
): FakeHandler {
  const runs: HandlerContext[] = [];
  return {
    id,
    displayName: `Fake ${id}`,
    formats,
    priority,
    externalTool: opts.external ? { id: `${id}-tool`, name: `${id} tool` } : undefined,
    runs,
    available: () => Promise.resolve(opts.available ?? { available: true }),
    run: async (ctx) => {
      runs.push(ctx);
      if (opts.run) return opts.run(ctx);
      await fs.writeFile(path.join(ctx.outDir, 'out.txt'), `${id} ran on ${ctx.input.name} as ${ctx.format.id}`);
      return { ok: true, primary: 'out.txt' };
    },
  };
}

export interface Harness {
  dispatcher: Dispatcher;
  cache: ResultCache;
  env: HandlerEnvironment;
  toolchainDir: string;
  confirms: ConfirmRequest[];
}

export function harness(
  root: string,
  handlers: Handler[],
  opts: {
    confirm?: (req: ConfirmRequest) => ConfirmAnswer;
    settings?: ToolSettings;
    resourcesDir?: string;
    /** Without a manager nothing is downloaded. */
    manager?: ToolchainManager;
    confirmDownload?: ConfirmDownload;
    /** The environment the toolbox sees; empty by default so the machine's own tools never leak in. */
    env?: NodeJS.ProcessEnv;
  } = {},
): Harness {
  const registry = new HandlerRegistry();
  for (const h of handlers) registry.register(h);
  const cache = new ResultCache(path.join(root, 'cache'), { maxBytes: () => 1024 * 1024 * 1024 });
  const toolchainDir = path.join(root, 'toolchain');
  const env: HandlerEnvironment = {
    logger: nullLogger,
    toolbox: new Toolbox({
      manager: opts.manager,
      settings: () => opts.settings ?? { javaPath: path.join(root, 'no-java-here') },
      confirmDownload: opts.confirmDownload,
      env: opts.env ?? {},
    }),
    resourcesDir: opts.resourcesDir ?? path.join(root, 'resources'),
    processTimeoutMs: 60_000,
  };
  const confirms: ConfirmRequest[] = [];
  const dispatcher = new Dispatcher({
    registry,
    env,
    cache,
    tempRoot: root,
    extensionVersion: 'test',
    confirmExternal: opts.confirm
      ? (req) => {
          confirms.push(req);
          return Promise.resolve(opts.confirm?.(req) ?? true);
        }
      : undefined,
  });
  return { dispatcher, cache, env, toolchainDir, confirms };
}
