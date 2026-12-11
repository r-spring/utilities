import * as vscode from 'vscode';
import * as path from 'node:path';
import { detect } from './detect.js';
import type { Handler, HandlerContext, HandlerResult } from './types.js';
import type { HandlerRegistry } from './registry.js';
import type { DecompilerFsProvider } from '../fs/decompileFsProvider.js';
import { SCHEME } from '../fs/decompileFsProvider.js';
import { getLogger } from '../util/logger.js';

export class Dispatcher {
  constructor(
    private readonly registry: HandlerRegistry,
    private readonly memfs: DecompilerFsProvider,
    private readonly extensionContext: vscode.ExtensionContext,
  ) {}

  /** Find and run the best available handler for a single file. */
  async decompile(
    uri: vscode.Uri,
    options: { handlerId?: string } = {},
  ): Promise<HandlerResult> {
    const logger = getLogger();
    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Decompiling ${path.basename(uri.fsPath)}`,
        cancellable: true,
      },
      async (progress, token) => {
        progress.report({ message: 'detecting format…' });
        const matches = await detect(uri);
        logger.info(`detected ${matches.length} format candidate(s) for ${uri.fsPath}: ${matches.map((m) => `${m.id}(${m.confidence.toFixed(2)})`).join(', ')}`);

        if (matches.length === 0) {
          return failed('No supported format detected', undefined);
        }

        // Pick handler: explicit override, else highest-priority handler for the
        // highest-confidence format that has an available handler.
        let chosen: { handler: Handler; matchIdx: number } | undefined;
        if (options.handlerId) {
          const h = this.registry.get(options.handlerId);
          if (!h) return failed(`Unknown handler: ${options.handlerId}`, undefined);
          chosen = { handler: h, matchIdx: 0 };
        } else {
          for (let i = 0; i < matches.length; i++) {
            const m = matches[i]!;
            for (const h of this.registry.candidatesFor(m.id)) {
              if (await h.available()) {
                chosen = { handler: h, matchIdx: i };
                break;
              }
            }
            if (chosen) break;
          }
        }

        if (!chosen) {
          const ids = matches.map((m) => m.id).join(', ');
          return failed(`No available handler for detected format(s): ${ids}`, undefined);
        }

        const winningMatch = matches[chosen.matchIdx]!;
        logger.info(`chosen handler: ${chosen.handler.id} for format ${winningMatch.id}`);

        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const anchorName = `${path.basename(uri.fsPath)}-${stamp}`;
        const anchor = vscode.Uri.from({ scheme: SCHEME, path: `/${anchorName}` });

        const ctx: HandlerContext = {
          uri,
          format: winningMatch,
          token,
          progress,
          output: this.memfs,
          anchor,
          storage: {
            globalStorage: this.extensionContext.globalStorageUri,
            workspaceStorage: this.extensionContext.storageUri,
          },
        };

        try {
          const result = await chosen.handler.run(ctx);
          if (result.kind === 'failed') {
            logger.error(`handler ${chosen.handler.id} failed: ${result.message ?? '(no message)'}`);
          }
          return result;
        } catch (err) {
          logger.error(`handler ${chosen.handler.id} threw: ${(err as Error).message}`);
          return failed((err as Error).message, { stack: (err as Error).stack });
        }
      },
    );
  }

  /** List handlers that COULD process the given URI, used for the "Decompile with…" picker. */
  async candidates(uri: vscode.Uri): Promise<{ handler: Handler; format: string }[]> {
    const matches = await detect(uri);
    const out: { handler: Handler; format: string }[] = [];
    for (const m of matches) {
      for (const h of this.registry.candidatesFor(m.id)) {
        out.push({ handler: h, format: m.id });
      }
    }
    return out;
  }
}

function failed(message: string, diagnostics: Record<string, unknown> | undefined): HandlerResult {
  return diagnostics !== undefined
    ? { kind: 'failed', message, diagnostics }
    : { kind: 'failed', message };
}
