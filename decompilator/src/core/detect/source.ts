import * as fs from 'node:fs/promises';

/** Random-access reads over a file or an in-memory buffer. */
export interface ByteSource {
  readonly size: number;
  /** Reads up to `length` bytes at `offset`. Returns fewer at the end of the file, never throws for range. */
  read(offset: number, length: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

/** Largest single read a parser may ask for. Protects memory against hostile headers. */
export const MAX_READ = 64 * 1024 * 1024;

export async function openFileSource(filePath: string): Promise<ByteSource> {
  const handle = await fs.open(filePath, 'r');
  let size: number;
  try {
    size = (await handle.stat()).size;
  } catch (err) {
    await handle.close();
    throw err;
  }
  return {
    size,
    async read(offset: number, length: number): Promise<Uint8Array> {
      if (offset < 0 || offset >= size || length <= 0) return new Uint8Array(0);
      const len = Math.min(length, size - offset, MAX_READ);
      const buf = Buffer.alloc(len);
      let done = 0;
      while (done < len) {
        const { bytesRead } = await handle.read(buf, done, len - done, offset + done);
        if (bytesRead === 0) break;
        done += bytesRead;
      }
      return buf.subarray(0, done);
    },
    close: () => handle.close(),
  };
}

export function bufferSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.length,
    read(offset: number, length: number): Promise<Uint8Array> {
      if (offset < 0 || offset >= bytes.length || length <= 0) {
        return Promise.resolve(new Uint8Array(0));
      }
      return Promise.resolve(bytes.subarray(offset, Math.min(bytes.length, offset + length)));
    },
    close: () => Promise.resolve(),
  };
}
