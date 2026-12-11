import type { DetailValue, FormatMatch } from '../types.js';
import type { ByteSource } from './source.js';
import { matchAt } from '../util/bytes.js';
import { describeLua } from '../bytecode/lua.js';
import { describeLuajit } from '../bytecode/luajit.js';
import { analyzeEvm, plausibleEvm, readEvmInput } from '../bytecode/evm.js';
import { documentClass, obfuscatedNames, parseSwf, swfHeader, swfSummary, type SwfHeader } from '../bytecode/swf.js';
import { AU3_MAGIC, SCRIPT_TOKENS, SCRIPT_UNICODE, findAu3, readAu3 } from '../bytecode/autoit.js';

/**
 * Detection for the bytecode formats: Lua, LuaJIT, Flash SWF, EVM. Called from detect/index.ts with
 * its context; reads the whole file when it is small enough to parse, so the report
 * can say whether debug information was stripped.
 */

export interface BytecodeProbeContext {
  src: ByteSource;
  head: Uint8Array;
  ext: string;
  name: string;
  out: {
    readonly matches: FormatMatch[];
    add(id: string, label: string, confidence: number, evidence: string, details?: Record<string, DetailValue>): void;
    note(text: string): void;
    warn(text: string): void;
  };
}

/** Files up to this size are parsed in full during detection. */
const PARSE_LIMIT = 32 * 1024 * 1024;

export async function probeBytecode(ctx: BytecodeProbeContext): Promise<void> {
  const swf = swfHeader(ctx.head);
  if (matchAt(ctx.head, 0, '\u001bLua')) await probeLua(ctx);
  else if (matchAt(ctx.head, 0, '\u001bLJ')) await probeLuajit(ctx);
  else if (swf) await probeSwf(ctx, swf);
  else if (!(await probeAutoit(ctx))) await probeEvm(ctx);
}

// ---------------------------------------------------------------------------
// Compiled AutoIt scripts: an AU3 archive in a Windows program, or an .a3x file
// ---------------------------------------------------------------------------

/** Programs up to this size are searched for the AU3 marker. */
const AU3_SCAN_LIMIT = 64 * 1024 * 1024;

async function probeAutoit({ src, head, out }: BytecodeProbeContext): Promise<boolean> {
  // Only Windows programs and bare .a3x archives; the search reads the whole file.
  if (!matchAt(head, 0, 'MZ') && !matchAt(head, 0, [...AU3_MAGIC])) return false;
  if (src.size < 64 || src.size > AU3_SCAN_LIMIT) return false;
  const bytes = src.size <= head.length ? head.subarray(0, src.size) : await src.read(0, src.size);
  const found = findAu3(bytes);
  const first = found[0];
  if (!first) return false;
  const archive = readAu3(bytes, first, { contents: false });
  const script = archive.entries.find((e) => e.kind === 'script');
  const files = archive.entries.filter((e) => e.kind === 'file');
  const scriptName = script?.name ? script.name.split(/[\\/]/).pop() : undefined;
  const details: Record<string, DetailValue> = {
    version: first.version,
    offset: first.offset,
    container: first.offset === 0 ? 'a3x' : 'program',
    files: files.length,
  };
  if (scriptName) details['script'] = scriptName;
  if (script) details['scriptForm'] = script.type === SCRIPT_TOKENS ? 'tokens' : script.type === SCRIPT_UNICODE ? 'unicode text' : 'text';
  if (archive.problems.length) details['problems'] = archive.problems;
  if (found.length > 1) out.note(`${found.length} AU3 archives were found; the first is read.`);
  const traits = [first.version === 'EA05' ? 'AutoIt 3.2.0 to 3.2.5' : 'AutoIt 3.2.6 or later', scriptName ?? '', files.length ? `${files.length} embedded file${files.length === 1 ? '' : 's'}` : ''].filter(Boolean);
  const confidence = script ? 0.99 : 0.6;
  if (!script) out.note(`The AU3 marker is there but no script could be read from it: ${archive.problems[0] ?? 'it may come from a modified AutoIt'}`);
  out.add('autoit-script', `Compiled AutoIt script (${traits.join(', ')})`, confidence, `"AU3!${first.version}" archive at byte ${first.offset}`, details);
  return true;
}

async function wholeFile(src: ByteSource, head: Uint8Array): Promise<Uint8Array | undefined> {
  if (src.size > PARSE_LIMIT) return undefined;
  return src.size <= head.length ? head.subarray(0, src.size) : src.read(0, src.size);
}

async function probeLua({ src, head, out }: BytecodeProbeContext): Promise<void> {
  const bytes = (await wholeFile(src, head)) ?? head;
  const info = describeLua(bytes);
  if (!info) return;
  const h = info.header;
  const details: Record<string, DetailValue> = { version: h.version, format: h.format };
  if (h.headerSize > 0 && h.problems.length === 0) {
    details['endianness'] = h.littleEndian ? 'little' : 'big';
    details['instructionSize'] = h.sizeInstruction;
    details['numberSize'] = h.sizeNumber;
  }
  const traits: string[] = [];
  let confidence = 1;
  if (h.problems.length > 0) {
    confidence = 0.8;
    details['problems'] = h.problems;
    out.note(`Lua header: ${h.problems.join('; ')}.`);
  }
  if (info.chunk) {
    const c = info.chunk;
    details['stripped'] = c.stripped;
    const fns = countFunctions(c.main);
    details['functions'] = fns.functions;
    details['instructions'] = fns.instructions;
    if (c.main.source) details['source'] = c.main.source.replace(/^[@=]/, '');
    traits.push(c.stripped ? 'stripped' : 'with debug info');
    if (c.stripped) out.note('The Lua bytecode is stripped (luac -s): local variable names, upvalue names and line numbers are gone, so the decompiled code uses invented names.');
    if (c.trailing > 0) out.note(`${c.trailing} byte(s) follow the Lua main function; they are not part of standard Lua bytecode.`);
  } else if (info.error) {
    details['parseError'] = info.error;
    out.note(`The Lua bytecode could not be read in full: ${info.error}.`);
  } else if (src.size > PARSE_LIMIT) {
    out.note('The Lua file is large, so only its header was read during detection.');
  }
  if (h.format !== 0) {
    traits.push('modified format');
    out.warn(
      `Non-standard Lua bytecode (format byte ${h.format}): this is a modified Lua, as many games ship. Its opcodes or layout may differ, so decompilers can fail or produce misleading code.`,
    );
  }
  if (h.versionByte === 0x55) out.note('Lua 5.5 bytecode: the listing does not read this version yet; unluac may.');
  out.add('lua-bytecode', `Lua ${h.version} bytecode${traits.length ? ` (${traits.join(', ')})` : ''}`, confidence, '"\\x1bLua" signature and header', details);
}

function countFunctions(main: { code: unknown[]; protos: unknown[] }): { functions: number; instructions: number } {
  let functions = 0;
  let instructions = 0;
  const walk = (f: { code: unknown[]; protos: unknown[] }): void => {
    functions++;
    instructions += f.code.length;
    for (const p of f.protos) walk(p as { code: unknown[]; protos: unknown[] });
  };
  walk(main);
  return { functions, instructions };
}

async function probeLuajit({ src, head, out }: BytecodeProbeContext): Promise<void> {
  const bytes = (await wholeFile(src, head)) ?? head;
  const info = describeLuajit(bytes);
  if (!info) return;
  const h = info.header;
  const details: Record<string, DetailValue> = {
    formatVersion: h.formatVersion,
    luajit: h.luajit,
    stripped: h.stripped,
    ffi: h.ffi,
    endianness: h.bigEndian ? 'big' : 'little',
  };
  if (h.fr2) details['fr2'] = true;
  if (h.chunkName) details['source'] = h.chunkName.replace(/^[@=]/, '');
  let confidence = 1;
  if (h.problems.length > 0) {
    confidence = 0.8;
    details['problems'] = h.problems;
    out.note(`LuaJIT header: ${h.problems.join('; ')}.`);
  }
  if (info.chunk) {
    details['functions'] = info.chunk.protos.length;
    details['instructions'] = info.chunk.protos.reduce((n, p) => n + p.code.length, 0);
  } else if (info.error) {
    details['parseError'] = info.error;
    out.note(`The LuaJIT bytecode could not be read in full: ${info.error}.`);
  }
  if (h.stripped) out.note('The LuaJIT bytecode is stripped: local names, upvalue names and line numbers are gone, so decompiled code uses invented names.');
  if (h.bigEndian) out.note('Big-endian LuaJIT bytecode: the listing reads it; LuaJIT Decompiler v2 does not.');
  const traits = [h.stripped ? 'stripped' : 'with debug info', h.ffi ? 'FFI' : ''].filter(Boolean);
  out.add('luajit-bytecode', `LuaJIT ${h.luajit} bytecode (${traits.join(', ')})`, confidence, `"\\x1bLJ" signature, format ${h.formatVersion}`, details);
}

// ---------------------------------------------------------------------------
// Flash SWF and Scaleform GFx
// ---------------------------------------------------------------------------

/** Detection unpacks at most this much of a compressed movie. */
const SWF_DETECT_UNPACKED = 256 * 1024 * 1024;

async function probeSwf({ src, head, out }: BytecodeProbeContext, header: SwfHeader): Promise<void> {
  const details: Record<string, DetailValue> = {
    version: header.version,
    compression: header.compression === 'lzma' ? 'LZMA' : header.compression,
    size: header.fileLength,
  };
  if (header.scaleform) details['scaleform'] = true;
  const traits: string[] = [`SWF ${header.version}`];
  const bytes = await wholeFile(src, head);
  if (!bytes) out.note('The movie is large, so only its header was read during detection.');
  else {
    try {
      const movie = parseSwf(bytes, SWF_DETECT_UNPACKED);
      const s = swfSummary(movie);
      Object.assign(details, {
        frames: movie.frameCount,
        frameRate: movie.frameRate,
        width: movie.width,
        height: movie.height,
        actionScript: s.as,
        classes: s.classes,
        actionBlocks: movie.actions.length,
      });
      const count = (kind: string): number => movie.characters.filter((c) => c.kind === kind).length;
      for (const [key, kind] of [
        ['binaryData', 'binary data'],
        ['images', 'image'],
        ['sounds', 'sound'],
        ['fonts', 'font'],
      ] as const) {
        const n = count(kind);
        if (n) details[key] = n;
      }
      const doc = documentClass(movie);
      if (doc) details['documentClass'] = doc;
      if (movie.product) details['product'] = movie.product;
      traits.push(s.as === 'none' ? 'no ActionScript' : `ActionScript ${s.as}`);
      if (s.classes) traits.push(`${s.classes} class${s.classes === 1 ? '' : 'es'}`);
      if (movie.problems.length) {
        details['problems'] = movie.problems;
        out.note(`SWF: ${movie.problems.slice(0, 3).join(' ')}`);
      }
      const odd = obfuscatedNames(movie);
      if (odd.length) {
        details['obfuscatedNames'] = odd.length;
        out.warn(`${odd.length} ActionScript class name(s) are not valid identifiers: the movie was run through an obfuscator. The original names cannot be recovered.`);
      }
      const inner = movie.characters.filter((c) => c.kind === 'binary data' && /Flash movie/.test(c.detail ?? ''));
      if (inner.length) {
        out.note(`${inner.length === 1 ? 'One binary data block holds' : `${inner.length} binary data blocks hold`} another Flash movie: a loader. "Decompile Deeply" decompiles ${inner.length === 1 ? 'it' : 'them'} too.`);
      }
    } catch (err) {
      details['parseError'] = err instanceof Error ? err.message : String(err);
      out.warn(`The movie could not be read: ${details['parseError']}.`);
    }
  }
  out.add('swf', `${header.scaleform ? 'Scaleform GFx movie' : 'Adobe Flash movie'} (${traits.join(', ')})`, 0.95, `"${header.signature}" header`, details);
}

// ---------------------------------------------------------------------------
// Ethereum (EVM) bytecode: raw bytes or hex text
// ---------------------------------------------------------------------------

/** Contract code is at most 48 KB (EIP-3860), so 4 MB of hex text is plenty. */
const EVM_LIMIT = 4 * 1024 * 1024;
/** Without a telling start, only files this small are read to look for the metadata trailer. */
const EVM_SNIFF_LIMIT = 256 * 1024;
const EVM_EXTENSIONS = ['.evm', '.bin', '.bin-runtime', '.hex', '.bytecode'];
/** Solidity's free-memory-pointer setup, PUSH1 0x80 PUSH1 0x40 MSTORE (0x60 in old versions). */
const EVM_PROLOGUES = [
  [0x60, 0x80, 0x60, 0x40, 0x52],
  [0x60, 0x60, 0x60, 0x40, 0x52],
];

async function probeEvm({ src, head, ext, out }: BytecodeProbeContext): Promise<void> {
  // EVM code has no magic number; a file another probe has recognised by its structure
  // (OLE, PE, an archive) is never also EVM, whatever its extension.
  if (out.matches.length > 0) return;
  if (src.size < 4 || src.size > EVM_LIMIT) return;
  const hexStart = /^\s*(0x)?[0-9a-fA-F]{8}/.test(Buffer.from(head.subarray(0, 64)).toString('latin1'));
  const binStart = EVM_PROLOGUES.some((p) => matchAt(head, 0, p));
  const extHint = EVM_EXTENSIONS.includes(ext);
  if (!hexStart && !binStart && !extHint && src.size > EVM_SNIFF_LIMIT) return;
  // Cheap gate for other binary files: a metadata trailer ends with its own length.
  if (!hexStart && !binStart && !extHint) {
    const tail = await src.read(src.size - 2, 2);
    const len = ((tail[0] ?? 0) << 8) | (tail[1] ?? 0);
    if (len < 2 || len > 256 || len + 2 > src.size) return;
  }
  const bytes = await wholeFile(src, head);
  if (!bytes) return;
  const input = readEvmInput(bytes);
  if (hexStart && input.encoding === 'binary' && !binStart) return;
  const a = analyzeEvm(input);
  const prologue = EVM_PROLOGUES.some((p) => matchAt(a.code, 0, p));
  let confidence = 0;
  if (prologue || a.metadata) confidence = input.encoding === 'hex' ? 0.95 : 0.9;
  else if (extHint && plausibleEvm(a)) confidence = input.encoding === 'hex' ? 0.75 : 0.6;
  if (confidence === 0) return;

  const details: Record<string, DetailValue> = {
    encoding: input.encoding,
    kind: a.kind,
    size: a.code.length,
    runtimeSize: a.runtime.length,
    functions: a.selectors.length,
    knownFunctions: a.selectors.filter((s) => s.signatures.length > 0).length,
  };
  if (a.metadata?.compiler) details['compiler'] = a.metadata.compiler;
  const hash = a.metadata?.fields.find(([k]) => k === 'ipfs' || k.startsWith('bzzr'));
  if (hash) details['metadataHash'] = `${hash[0]} ${hash[1]}`;
  if (a.trailing) details['constructorArguments'] = a.trailing.length;
  if (a.eof) details['eof'] = true;

  const traits = [a.kind === 'creation' ? 'creation code' : 'runtime code', a.metadata?.compiler ?? '', `${a.selectors.length} function${a.selectors.length === 1 ? '' : 's'}`].filter(Boolean);
  const evidence = [
    input.encoding === 'hex' ? 'hex text' : 'raw bytes',
    prologue ? 'Solidity prologue 60 80 60 40 52' : '',
    a.metadata ? 'compiler metadata trailer' : '',
    !prologue && !a.metadata ? `"${ext}" extension and valid opcodes` : '',
  ].filter(Boolean);
  out.add('evm-bytecode', `Ethereum (EVM) bytecode (${traits.join(', ')})`, confidence, evidence.join(', '), details);
  if (a.kind === 'creation') {
    out.note('Creation code: the constructor and the runtime code are listed separately; the decompiler works on the runtime code.');
  }
  if (a.trailing) out.note(`${a.trailing.length} bytes follow the runtime code, usually the constructor arguments of a deployment.`);
  if (a.eof) out.warn('This looks like an EOF container (it starts with 0xEF00). Ethereum has not adopted EOF; the tools here read legacy bytecode only.');
}