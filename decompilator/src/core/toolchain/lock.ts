import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/**
 * A lock file shared by every VS Code window (and any other process) on this
 * machine. `open(..., 'wx')` is atomic on every OS. The holder refreshes the file's
 * time every few seconds; a lock whose owner process is gone, or that has not been
 * refreshed for `staleMs`, is taken over.
 */

export interface LockOptions {
  signal?: AbortSignal | undefined;
  /** A lock not refreshed for this long is stale. Default 2 minutes. */
  staleMs?: number | undefined;
  /** Called once when the lock is busy and we start waiting. */
  onWait?: (() => void) | undefined;
  pollMs?: number | undefined;
}

const HEARTBEAT_MS = 5_000;

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function isStale(file: string, staleMs: number): Promise<boolean> {
  try {
    const [text, st] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
    const owner = (JSON.parse(text) as { pid?: unknown }).pid;
    if (typeof owner === 'number' && owner !== process.pid && !alive(owner)) return true;
    return Date.now() - st.mtimeMs > staleMs;
  } catch {
    // Unreadable or half-written: stale only when it is also old.
    const st = await fs.stat(file).catch(() => undefined);
    return st !== undefined && Date.now() - st.mtimeMs > staleMs;
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(): Error {
  const e = new Error('cancelled');
  e.name = 'AbortError';
  return e;
}

export async function withLock<T>(file: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const staleMs = opts.staleMs ?? 120_000;
  await fs.mkdir(path.dirname(file), { recursive: true });
  let waited = false;
  for (;;) {
    if (opts.signal?.aborted) throw abortError();
    try {
      const handle = await fs.open(file, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (await isStale(file, staleMs)) {
      await fs.rm(file, { force: true }).catch(() => undefined);
      continue;
    }
    if (!waited) {
      waited = true;
      opts.onWait?.();
    }
    await sleep(opts.pollMs ?? 500, opts.signal);
  }

  const heartbeat = setInterval(() => {
    const now = new Date();
    void fs.utimes(file, now, now).catch(() => undefined);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    await fs.rm(file, { force: true }).catch(() => undefined);
  }
}
