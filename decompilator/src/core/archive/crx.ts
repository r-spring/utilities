import { matchAt, u32le } from '../util/bytes.js';
import { UserError } from '../types.js';

/**
 * Chrome extension (CRX) headers.
 *
 * CRX3: "Cr24", u32 version = 3, u32 header length N, N bytes of protobuf header, then a ZIP.
 * CRX2: "Cr24", u32 version = 2, u32 public-key length, u32 signature length, key, signature, then a ZIP.
 * "CrOD" marks a differential update, which holds only a binary diff.
 */

export interface CrxInfo {
  version: 2 | 3;
  /** Offset of the ZIP archive inside the file. */
  zipOffset: number;
  headerLength?: number | undefined;
  publicKeyLength?: number | undefined;
  signatureLength?: number | undefined;
}

export class CrxError extends UserError {}

export function parseCrxHeader(head: Uint8Array, fileSize: number): CrxInfo {
  if (matchAt(head, 0, 'CrOD')) {
    throw new CrxError(
      'This is a differential CRX update ("CrOD"). It only holds the changes against an older version of the extension, so it cannot be unpacked on its own. Download the full .crx instead.',
    );
  }
  if (!matchAt(head, 0, 'Cr24')) throw new CrxError('This is not a CRX file: the "Cr24" signature is missing.');
  if (head.length < 12) throw new CrxError('The CRX file is truncated: its header is incomplete.');
  const version = u32le(head, 4);
  let info: CrxInfo;
  if (version === 3) {
    const headerLength = u32le(head, 8);
    info = { version: 3, zipOffset: 12 + headerLength, headerLength };
  } else if (version === 2) {
    if (head.length < 16) throw new CrxError('The CRX file is truncated: its header is incomplete.');
    const publicKeyLength = u32le(head, 8);
    const signatureLength = u32le(head, 12);
    info = { version: 2, zipOffset: 16 + publicKeyLength + signatureLength, publicKeyLength, signatureLength };
  } else {
    throw new CrxError(`CRX version ${version} is not supported (only versions 2 and 3 exist).`);
  }
  if (info.zipOffset >= fileSize) {
    throw new CrxError(
      `The CRX header says the archive starts at byte ${info.zipOffset}, but the file has only ${fileSize} bytes. The download is probably incomplete.`,
    );
  }
  return info;
}
