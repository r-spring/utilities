import * as path from 'node:path';
import { RootsPolicy, createAiService, refuseDownloads, sessionProvider } from '../core/ai/index.js';
import { ghidraAvailable } from '../core/native/ghidraAvailable.js';
import { GhidraProjectStore } from '../core/native/ghidraProject.js';
import { GhidraSessions, NATIVE_FORMATS } from '../core/native/ghidraSession.js';
import { ResultCache } from '../core/cache.js';
import { Dispatcher } from '../core/dispatcher.js';
import { createDefaultHandlers } from '../core/handlers/index.js';
import { HandlerRegistry } from '../core/registry.js';
import { ToolchainManager } from '../core/toolchain/manager.js';
import { Toolbox } from '../core/toolchain/toolbox.js';
import { UserError, errorMessage, type HandlerEnvironment, type Logger } from '../core/types.js';
import { USAGE, UsageError, defaultStorageOptions, locations, parseArgs } from './cli.js';
import { createMcpServer } from './server.js';

/**
 * `dist/mcp.js`: the MCP server over stdio. stdout carries the protocol, so every log
 * line goes to stderr.
 */

declare const __DECOMPILATOR_VERSION__: string | undefined;

function stderrLogger(verbose: boolean): Logger {
  const write = (level: string) => (message: string) => {
    process.stderr.write(`[decompilator ${level}] ${message}\n`);
  };
  const quiet = () => undefined;
  return { trace: quiet, debug: verbose ? write('debug') : quiet, info: write('info'), warn: write('warn'), error: write('error') };
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  const version = typeof __DECOMPILATOR_VERSION__ === 'string' ? __DECOMPILATOR_VERSION__ : 'dev';
  if (cli.help) {
    process.stderr.write(`${USAGE}\n`);
    return;
  }
  if (cli.version) {
    process.stderr.write(`${version}\n`);
    return;
  }
  const logger = stderrLogger(cli.verbose);
  // dist/mcp.js -> the extension folder, which holds scripts/ (the Ghidra script).
  const scriptDir = __dirname;
  const resourcesDir = path.dirname(scriptDir);
  const where = locations(cli, defaultStorageOptions(scriptDir));
  const access = await RootsPolicy.create(cli.allow);

  const manager = new ToolchainManager(where.toolchainDir, { logger });
  const toolbox = new Toolbox({
    manager,
    settings: () => cli.tools,
    // Never download: no network from this server. The message replaces the usual question.
    confirmDownload: refuseDownloads(),
    logger,
  });
  // Native programs: one Ghidra process per program, kept open between calls. Analysed
  // projects go next to the extension's (so each reuses the other's analysis), or next
  // to a --cache folder, never inside it (clearing the cache empties that folder).
  const projectsDir = cli.cache ? `${where.cacheDir}-ghidra-projects` : path.join(path.dirname(where.cacheDir), 'ghidra-projects');
  const nativeSessions = new GhidraSessions({
    toolbox,
    resourcesDir,
    store: new GhidraProjectStore(projectsDir, { logger }),
    logger,
    processTimeoutMs: () => cli.timeoutMinutes * 60 * 1000,
  });
  const env: HandlerEnvironment = { logger, toolbox, resourcesDir, processTimeoutMs: cli.timeoutMinutes * 60 * 1000, nativeSessions };
  const registry = new HandlerRegistry();
  for (const h of createDefaultHandlers()) registry.register(h);
  const cache = new ResultCache(where.cacheDir, { maxBytes: () => cli.cacheMaxMb * 1024 * 1024, logger });
  const dispatcher = new Dispatcher({ registry, env, cache, extensionVersion: version });

  const svc = createAiService({
    dispatcher,
    registry,
    cache,
    toolbox,
    access,
    downloads: 'never',
    logger,
    native: sessionProvider(nativeSessions, { formats: [...NATIVE_FORMATS], available: ghidraAvailable(toolbox, false) }),
    setup: () => [...where.notes, `Server version ${version}, extension folder ${resourcesDir}.`],
  });
  const server = await createMcpServer(svc, { version });
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const transport = new StdioServerTransport();

  const shutdown = (): void => {
    // Ghidra sessions are asked to stop (they save renamed functions), then killed.
    void svc
      .dispose()
      .catch(() => undefined)
      .then(() => nativeSessions.dispose())
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.stdin.on('end', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await server.connect(transport);
  logger.info(`MCP server ${version} ready: ${access.describe()}.`);
  for (const n of where.notes) logger.info(n);
  logger.info(`Ghidra's analysed programs: ${projectsDir}.`);
}

main().catch((err: unknown) => {
  const usage = err instanceof UsageError;
  process.stderr.write(`decompilator-mcp: ${errorMessage(err)}\n${usage ? `\n${USAGE}\n` : ''}`);
  process.exit(usage || err instanceof UserError ? 2 : 1);
});
