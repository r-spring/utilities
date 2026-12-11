import { Transform, type TransformCallback } from 'node:stream';
import { UserError } from '../types.js';
import { formatBytes } from '../util/bytes.js';

/** Limits for unpacking untrusted archives (zip bombs, huge entry counts). */
export interface ExtractLimits {
  /** Total bytes written for one archive. */
  maxTotalBytes: number;
  /** Number of files and folders. */
  maxEntries: number;
  /** Bytes for any one file. */
  maxEntryBytes: number;
  /** Uncompressed / compressed, checked once a file passes `ratioGraceBytes`. */
  maxRatio: number;
  ratioGraceBytes: number;
}

export const DEFAULT_LIMITS: ExtractLimits = {
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  maxEntries: 200_000,
  maxEntryBytes: 2 * 1024 * 1024 * 1024,
  maxRatio: 200,
  ratioGraceBytes: 8 * 1024 * 1024,
};

export class LimitError extends UserError {
  constructor(message: string) {
    super(`${message} Unpacking stopped to protect your disk and memory (this is how zip bombs are caught).`);
    this.name = 'LimitError';
  }
}

/** Running totals across one archive. */
export class LimitTracker {
  totalBytes = 0;
  entries = 0;
  constructor(readonly limits: ExtractLimits) {}

  countEntry(): void {
    this.entries++;
    if (this.entries > this.limits.maxEntries) {
      throw new LimitError(`The archive has more than ${this.limits.maxEntries.toLocaleString('en-US')} entries.`);
    }
  }

  checkDeclared(totalDeclared: number, entryCount: number, largest: { name: string; size: number } | undefined): void {
    if (entryCount > this.limits.maxEntries) {
      throw new LimitError(
        `The archive lists ${entryCount.toLocaleString('en-US')} entries; the limit is ${this.limits.maxEntries.toLocaleString('en-US')}.`,
      );
    }
    if (totalDeclared > this.limits.maxTotalBytes) {
      throw new LimitError(
        `The archive would unpack to ${formatBytes(totalDeclared)}; the limit is ${formatBytes(this.limits.maxTotalBytes)}.`,
      );
    }
    if (largest && largest.size > this.limits.maxEntryBytes) {
      throw new LimitError(
        `"${largest.name}" would unpack to ${formatBytes(largest.size)}; the limit for one file is ${formatBytes(this.limits.maxEntryBytes)}.`,
      );
    }
  }

  /**
   * A pass-through stream that counts bytes for one entry and stops when a limit is
   * crossed. `declaredSize` is what the archive claims; producing more is an error.
   */
  meter(name: string, compressedSize: number, declaredSize: number | undefined): Transform {
    let entryBytes = 0;
    const limits = this.limits;
    return new Transform({
      transform: (chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) => {
        entryBytes += chunk.length;
        this.totalBytes += chunk.length;
        if (declaredSize !== undefined && entryBytes > declaredSize) {
          cb(new LimitError(`"${name}" unpacks to more bytes than the archive declares (${formatBytes(declaredSize)}).`));
          return;
        }
        if (entryBytes > limits.maxEntryBytes) {
          cb(new LimitError(`"${name}" is larger than ${formatBytes(limits.maxEntryBytes)}.`));
          return;
        }
        if (this.totalBytes > limits.maxTotalBytes) {
          cb(new LimitError(`The archive unpacks to more than ${formatBytes(limits.maxTotalBytes)}.`));
          return;
        }
        if (entryBytes > limits.ratioGraceBytes && entryBytes / Math.max(1, compressedSize) > limits.maxRatio) {
          cb(
            new LimitError(
              `"${name}" expands more than ${limits.maxRatio} times (${formatBytes(compressedSize)} compressed, over ${formatBytes(entryBytes)} so far).`,
            ),
          );
          return;
        }
        cb(null, chunk);
      },
    });
  }
}
