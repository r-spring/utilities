import * as fs from 'node:fs/promises';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { extractZipToMemfs } from './zip-based.js';
import { getLogger } from '../util/logger.js';

/**
 * CRX3 (Chrome Web Store) and CRX2 (legacy) extractor.
 *
 * CRX3 layout:
 *   0   "Cr24"
 *   4   u32 version = 3
 *   8   u32 headerLen N
 *   12  N bytes CrxFileHeader (protobuf — we don't parse it)
 *   12+N rest = standard ZIP archive
 *
 * CRX2 layout:
 *   0   "Cr24"
 *   4   u32 version = 2
 *   8   u32 publicKeyLen
 *   12  u32 signatureLen
 *   16  publicKeyLen bytes
 *      signatureLen bytes
 *      rest = ZIP
 */
export class CrxExtractHandler implements Handler {
  readonly id = 'crx-extract';
  readonly displayName = 'Extract Chrome / Edge extension (.crx)';
  readonly formats = ['crx'];
  readonly priority = 100;

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    ctx.progress.report({ message: 'reading CRX header…', increment: 5 });
    const data = await fs.readFile(ctx.uri.fsPath);

    if (data.length < 16) {
      return { kind: 'failed', message: 'file too small to be a CRX' };
    }

    // Magic "Cr24"
    if (data[0] !== 0x43 || data[1] !== 0x72 || data[2] !== 0x32 || data[3] !== 0x34) {
      return { kind: 'failed', message: 'invalid magic — not a CRX archive' };
    }
    const version = readU32LE(data, 4);
    let zipStart: number;
    if (version === 3) {
      const headerLen = readU32LE(data, 8);
      zipStart = 12 + headerLen;
      logger.info(`crx3: headerLen=${headerLen}, zipStart=${zipStart}`);
    } else if (version === 2) {
      const pubKeyLen = readU32LE(data, 8);
      const sigLen = readU32LE(data, 12);
      zipStart = 16 + pubKeyLen + sigLen;
      logger.info(`crx2: pubKeyLen=${pubKeyLen}, sigLen=${sigLen}, zipStart=${zipStart}`);
    } else {
      return { kind: 'failed', message: `unsupported CRX version: ${version}` };
    }

    if (zipStart >= data.length) {
      return { kind: 'failed', message: 'CRX header exceeds file size — truncated archive?' };
    }

    const zipBytes = data.subarray(zipStart);
    ctx.progress.report({ message: 'unpacking ZIP payload…', increment: 10 });
    return await extractZipToMemfs(ctx, zipBytes);
  }
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (
    (buf[off] ?? 0) |
    ((buf[off + 1] ?? 0) << 8) |
    ((buf[off + 2] ?? 0) << 16) |
    ((buf[off + 3] ?? 0) << 24)
  ) >>> 0;
}
