import * as fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

/** Reading part of a text file for a model: by lines, with hard size limits. */

export const READ_DEFAULT_LINES = 400;
export const READ_MAX_LINES = 2000;
/** Bytes of text one call returns at most. */
export const READ_MAX_BYTES = 96 * 1024;
/** A line longer than this is cut. */
export const READ_MAX_LINE_CHARS = 4000;
/** Files up to this size are read whole (so the total line count is known). */
const WHOLE_FILE_BYTES = 32 * 1024 * 1024;
const CHUNK = 256 * 1024;

export interface ReadOptions {
  /** 1-based. */
  startLine: number;
  maxLines: number;
  maxBytes?: number | undefined;
  lineNumbers: boolean;
}

export type ReadResult =
  | {
      kind: 'text';
      /** The lines, numbered when asked. */
      text: string;
      firstLine: number;
      lastLine: number;
      /** Undefined when the file is too big to count cheaply. */
      totalLines: number | undefined;
      size: number;
      /** Lines that were cut at READ_MAX_LINE_CHARS. */
      cutLines: number[];
      /** The byte limit stopped the read before maxLines. */
      stoppedBySize: boolean;
      /** There is more after lastLine. */
      more: boolean;
    }
  | { kind: 'binary'; size: number; head: string }
  | { kind: 'empty' };

/** True when the bytes look like a binary file: a NUL byte, or mostly control characters. */
export function looksBinary(buf: Uint8Array): boolean {
  if (buf.length === 0) return false;
  // UTF-16 text starts with a byte order mark.
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) return false;
  let control = 0;
  for (const b of buf) {
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) control++;
  }
  return control / buf.length > 0.1;
}

function decode(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  const text = buf.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function hexHead(buf: Uint8Array, n = 64): string {
  return Buffer.from(buf.subarray(0, n)).toString('hex').replace(/(..)/g, '$1 ').trim();
}

export async function readSlice(file: string, opts: ReadOptions): Promise<ReadResult> {
  const maxBytes = Math.min(opts.maxBytes ?? READ_MAX_BYTES, READ_MAX_BYTES);
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size === 0) return { kind: 'empty' };
    const probe = Buffer.alloc(Math.min(size, 8192));
    await handle.read(probe, 0, probe.length, 0);
    if (looksBinary(probe)) return { kind: 'binary', size, head: hexHead(probe) };

    let lines: string[];
    let complete: boolean;
    if (size <= WHOLE_FILE_BYTES) {
      const buf = Buffer.alloc(size);
      await handle.read(buf, 0, size, 0);
      lines = decode(buf).split(/\r?\n/);
      if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
      complete = true;
    } else {
      // Big file: read chunks until the wanted lines are in hand.
      lines = [];
      let carry = '';
      let pos = 0;
      const need = opts.startLine - 1 + opts.maxLines + 1;
      const chunk = Buffer.alloc(CHUNK);
      const decoder = new StringDecoder('utf8');
      while (pos < size && lines.length < need) {
        const { bytesRead } = await handle.read(chunk, 0, CHUNK, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        const parts = (carry + decoder.write(chunk.subarray(0, bytesRead))).split(/\r?\n/);
        carry = parts.pop() ?? '';
        lines.push(...parts);
        // A single enormous line: keep only what can be shown.
        if (carry.length > READ_MAX_LINE_CHARS * 4) carry = carry.slice(0, READ_MAX_LINE_CHARS * 4);
      }
      complete = pos >= size;
      if (complete && carry !== '') lines.push(carry);
    }

    const total = complete ? lines.length : undefined;
    const start = Math.max(1, opts.startLine);
    if (start > lines.length) {
      return { kind: 'text', text: '', firstLine: start, lastLine: start - 1, totalLines: total, size, cutLines: [], stoppedBySize: false, more: false };
    }
    const width = String(Math.min(start + opts.maxLines - 1, lines.length)).length;
    const out: string[] = [];
    const cutLines: number[] = [];
    let bytes = 0;
    let stoppedBySize = false;
    let n = start;
    for (; n < start + opts.maxLines && n <= lines.length; n++) {
      let line = lines[n - 1] ?? '';
      if (line.length > READ_MAX_LINE_CHARS) {
        line = `${line.slice(0, READ_MAX_LINE_CHARS)} [… cut: the line has ${line.length.toLocaleString('en-US')} characters]`;
        cutLines.push(n);
      }
      const shown = opts.lineNumbers ? `${String(n).padStart(width)}\t${line}` : line;
      const cost = Buffer.byteLength(shown) + 1;
      if (bytes + cost > maxBytes && out.length > 0) {
        stoppedBySize = true;
        break;
      }
      out.push(shown);
      bytes += cost;
    }
    const lastLine = n - 1;
    return {
      kind: 'text',
      text: out.join('\n'),
      firstLine: start,
      lastLine,
      totalLines: total,
      size,
      cutLines,
      stoppedBySize,
      more: lastLine < lines.length || !complete,
    };
  } finally {
    await handle.close();
  }
}
