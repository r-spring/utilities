import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';

/**
 * Handles plain-ZIP container formats: .xpi, .vsix, .msix, .appx, .appxbundle,
 * .jar (when the user just wants to browse, not decompile), .zip, .android-aab
 * (browsing only), and the "tail" of a CRX3 (handled by CrxExtractHandler which
 * strips the header and reuses this).
 *
 * For .apk we let JADX handle the proper decompile; this handler is the fallback
 * when no Java toolchain is configured ("at least let me see the manifest").
 */
export class ZipBasedHandler implements Handler {
  readonly id = 'zip-extract';
  readonly displayName = 'Extract ZIP container';
  readonly formats = [
    'zip',
    'xpi',
    'vsix',
    'msix',
    'java-jar',
    'android-apk',
    'android-aab',
  ];
  readonly priority = 10;

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    ctx.progress.report({ message: 'reading archive…', increment: 5 });
    const data = await fs.readFile(ctx.uri.fsPath);
    return await extractZipToMemfs(ctx, data);
  }
}

/** Extract a ZIP archive (as Uint8Array) into the memfs anchor. */
export async function extractZipToMemfs(
  ctx: HandlerContext,
  zipBytes: Uint8Array,
): Promise<HandlerResult> {
  const logger = getLogger();
  ctx.output.createDirectory(ctx.anchor);
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zipBytes);
  } catch (err) {
    return {
      kind: 'failed',
      message: `not a valid ZIP archive: ${(err as Error).message}`,
    };
  }
  const names = Object.keys(entries);
  logger.info(`zip-extract: ${names.length} entries`);
  let manifestUri: vscode.Uri | undefined;
  let manifestLang: string | undefined;
  const total = names.length;
  let i = 0;
  for (const [name, bytes] of Object.entries(entries)) {
    if (ctx.token.isCancellationRequested) {
      return { kind: 'failed', message: 'cancelled' };
    }
    if (name.endsWith('/')) {
      const dirUri = childUri(ctx.anchor, name);
      ctx.output.createDirectory(dirUri);
    } else {
      const fileUri = childUri(ctx.anchor, name);
      ensureParent(ctx, fileUri);
      ctx.output.writeFile(fileUri, bytes, { create: true, overwrite: true });
      const base = path.posix.basename(name).toLowerCase();
      if (
        !manifestUri &&
        (base === 'manifest.json' ||
          base === 'manifest.webmanifest' ||
          base === 'extension.vsixmanifest' ||
          base === 'androidmanifest.xml' ||
          base === 'appxmanifest.xml' ||
          base === 'install.rdf')
      ) {
        manifestUri = fileUri;
        manifestLang = base.endsWith('.json') || base.endsWith('.webmanifest') ? 'json' : 'xml';
      }
    }
    i++;
    if (i % 50 === 0) {
      ctx.progress.report({
        message: `unpacking ${i}/${total}`,
        increment: (50 / total) * 100,
      });
    }
  }
  ctx.progress.report({ message: `unpacked ${i} entries`, increment: 100 });
  return manifestUri && manifestLang
    ? { kind: 'tree', primaryUri: manifestUri, language: manifestLang }
    : { kind: 'tree' };
}

function childUri(anchor: vscode.Uri, relPath: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: anchor.scheme,
    path: path.posix.join(anchor.path, relPath.replace(/\\/g, '/')),
  });
}

function ensureParent(ctx: HandlerContext, fileUri: vscode.Uri): void {
  const parts = fileUri.path.split('/').filter(Boolean);
  parts.pop();
  let curr = vscode.Uri.from({ scheme: fileUri.scheme, path: '/' });
  for (const p of parts) {
    curr = vscode.Uri.from({ scheme: curr.scheme, path: path.posix.join(curr.path, p) });
    try {
      ctx.output.createDirectory(curr);
    } catch {
      // already exists
    }
  }
}

/** Helper exported for tests / programmatic use. */
export function _decodeText(bytes: Uint8Array): string {
  return strFromU8(bytes);
}
