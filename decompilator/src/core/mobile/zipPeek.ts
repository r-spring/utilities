import * as zlib from 'node:zlib';
import type { ByteSource } from '../detect/source.js';
import { entryDataOffset, type ZipEntry } from '../archive/zipReader.js';

/**
 * The first bytes of a ZIP entry without unpacking the whole of it: enough to read a
 * magic number and a version (Hermes bytecode, IL2CPP metadata, assembly stores).
 * Undefined for methods other than store and deflate, encrypted entries and damage;
 * possibly fewer bytes than asked for when the entry is short.
 */
export async function peekZipEntry(src: ByteSource, entry: ZipEntry, bytes: number): Promise<Uint8Array | undefined> {
  if (entry.encrypted || entry.isDirectory) return undefined;
  try {
    const start = await entryDataOffset(src, entry);
    if (entry.method === 0) return await src.read(start, Math.min(bytes, entry.compressedSize));
    if (entry.method !== 8) return undefined;
    const chunk = await src.read(start, Math.min(entry.compressedSize, Math.max(16 * 1024, bytes * 8)));
    return await inflateHead(chunk, bytes);
  } catch {
    return undefined;
  }
}

/** Inflate until `want` bytes are out, then stop (the input may be cut anywhere). */
function inflateHead(chunk: Uint8Array, want: number): Promise<Uint8Array> {
  return new Promise((resolve) => {
    const inf = zlib.createInflateRaw({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const parts: Buffer[] = [];
    let got = 0;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      inf.removeAllListeners('data');
      inf.destroy();
      const all = Buffer.concat(parts);
      resolve(new Uint8Array(all.buffer, all.byteOffset, Math.min(all.length, want)));
    };
    inf.on('data', (d: Buffer) => {
      parts.push(d);
      got += d.length;
      if (got >= want) finish();
    });
    inf.on('end', finish);
    inf.on('error', finish);
    inf.on('close', finish);
    inf.end(chunk);
  });
}
