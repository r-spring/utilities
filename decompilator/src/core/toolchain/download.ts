import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { UserError } from '../types.js';
import { formatBytes } from '../util/bytes.js';

export class ChecksumError extends UserError {}

export interface DownloadOptions {
  signal?: AbortSignal | undefined;
  /** Called with bytes received so far and the expected total. */
  onProgress?: ((received: number, total: number) => void) | undefined;
  /** Give up when no data arrives for this long. Default 60 s. */
  inactivityMs?: number | undefined;
  /** For tests. */
  fetchImpl?: typeof fetch | undefined;
}

export interface Expected {
  sha256: string;
  size: number;
}

/**
 * Download `url` to `dest`, refusing anything that is not exactly `expected.size`
 * bytes with SHA-256 `expected.sha256`. The hash is computed while streaming; a
 * download that grows past the expected size is stopped at once. On any failure
 * `dest` is deleted.
 */
export async function downloadVerified(url: string, dest: string, expected: Expected, opts: DownloadOptions = {}): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(expected.sha256)) throw new ChecksumError(`No valid SHA-256 is pinned for ${url}; it will not be downloaded.`);
  if (!Number.isSafeInteger(expected.size) || expected.size <= 0) throw new ChecksumError(`No size is pinned for ${url}; it will not be downloaded.`);
  const host = safeHost(url);
  const idle = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal;
  const inactivityMs = opts.inactivityMs ?? 60_000;
  let idleTimer: NodeJS.Timeout | undefined;
  const touch = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => idle.abort(), inactivityMs);
  };

  const doFetch = opts.fetchImpl ?? fetch;
  let received = 0;
  const hash = createHash('sha256');
  try {
    touch();
    let res: Response;
    try {
      res = await doFetch(url, { signal, redirect: 'follow', headers: { 'user-agent': 'decompilator-vscode' } });
    } catch (err) {
      throw networkError(err, host, idle.signal.aborted, inactivityMs, opts.signal);
    }
    if (!res.ok || !res.body) throw new UserError(`The download from ${host} failed: HTTP ${res.status} ${res.statusText}.`);
    const announced = Number(res.headers.get('content-length') ?? NaN);
    if (Number.isFinite(announced) && announced !== expected.size && res.headers.get('content-encoding') === null) {
      throw new ChecksumError(`${host} offers ${formatBytes(announced)} instead of the pinned ${formatBytes(expected.size)}; the file was not downloaded.`);
    }
    const meter = new Transform({
      transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
        touch();
        received += chunk.length;
        if (received > expected.size) {
          cb(new ChecksumError(`The download from ${host} is larger than the pinned ${formatBytes(expected.size)}; it was stopped.`));
          return;
        }
        hash.update(chunk);
        opts.onProgress?.(received, expected.size);
        cb(null, chunk);
      },
    });
    try {
      // Read ahead up to 8 MB while the disk catches up. Without it the HTTP parser pauses,
      // and a server that then closes the connection (SourceForge's mirrors do) trips an
      // assertion inside Node's fetch (undici: assert(!this.paused)) after the download.
      const body = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream, { highWaterMark: 8 * 1024 * 1024 });
      await pipeline(body, meter, createWriteStream(dest), { signal });
    } catch (err) {
      if (err instanceof UserError) throw err;
      throw networkError(err, host, idle.signal.aborted, inactivityMs, opts.signal);
    }
    if (received !== expected.size) {
      throw new ChecksumError(`The download from ${host} ended after ${formatBytes(received)} of ${formatBytes(expected.size)}.`);
    }
    const got = hash.digest('hex');
    if (got !== expected.sha256) {
      throw new ChecksumError(
        `The file from ${url} does not match its pinned checksum (expected SHA-256 ${expected.sha256}, got ${got}). It was deleted and not used.`,
      );
    }
  } catch (err) {
    await fs.rm(dest, { force: true }).catch(() => undefined);
    throw err;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function networkError(err: unknown, host: string, idle: boolean, inactivityMs: number, userSignal: AbortSignal | undefined): Error {
  if (userSignal?.aborted) {
    const e = new Error('cancelled');
    e.name = 'AbortError';
    return e;
  }
  if (idle) return new UserError(`The download from ${host} stalled: no data for ${Math.round(inactivityMs / 1000)} s.`);
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  const detail = cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
  return new UserError(`Could not download from ${host} (${detail}). Check the internet connection or proxy settings.`);
}
