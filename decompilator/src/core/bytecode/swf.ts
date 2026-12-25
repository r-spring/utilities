import * as zlib from 'node:zlib';
import { ByteReader, ParseError, decodeText } from './reader.js';
import { decodeLzma, parseLzmaProperties } from './lzma.js';
import { encodePng } from './png.js';

/**
 * Adobe Flash (SWF) and Scaleform GFx movies: the header, the three compressions
 * (none, zlib, LZMA), the tag list, the ActionScript 3 class names inside DoABC tags,
 * the ActionScript 1/2 blocks, and the embedded assets (binary data, images, sounds).
 *
 * The ActionScript itself is decompiled by JPEXS FFDec; this module gives the listing
 * that goes with it, and the whole answer when FFDec cannot run.
 */

export type SwfCompression = 'none' | 'zlib' | 'lzma';

export interface SwfHeader {
  signature: string;
  compression: SwfCompression;
  /** A Scaleform GFx movie (GFX/CFX), used by game user interfaces. */
  scaleform: boolean;
  version: number;
  /** The unpacked size of the whole file, header included, as the header states it. */
  fileLength: number;
}

const SIGNATURES: Readonly<Record<string, { compression: SwfCompression; scaleform: boolean }>> = {
  FWS: { compression: 'none', scaleform: false },
  CWS: { compression: 'zlib', scaleform: false },
  ZWS: { compression: 'lzma', scaleform: false },
  GFX: { compression: 'none', scaleform: true },
  CFX: { compression: 'zlib', scaleform: true },
};

/** The header, when the bytes start like a SWF or GFx movie. */
export function swfHeader(bytes: Uint8Array): SwfHeader | undefined {
  if (bytes.length < 8) return undefined;
  const signature = String.fromCharCode(bytes[0] as number, bytes[1] as number, bytes[2] as number);
  const kind = SIGNATURES[signature];
  const version = bytes[3] as number;
  if (!kind || version === 0 || version >= 60) return undefined;
  const fileLength = ((bytes[4] as number) | ((bytes[5] as number) << 8) | ((bytes[6] as number) << 16) | ((bytes[7] as number) << 24)) >>> 0;
  return { signature, ...kind, version, fileLength };
}

export interface SwfData {
  header: SwfHeader;
  /** The movie unpacked, from its 8-byte header on. */
  data: Uint8Array;
  problems: string[];
}

export const SWF_MAX_UNPACKED = 512 * 1024 * 1024;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Undo the zlib or LZMA compression. Throws a ParseError when that is impossible. */
export function unpackSwf(bytes: Uint8Array, maxOutput = SWF_MAX_UNPACKED): SwfData {
  const header = swfHeader(bytes);
  if (!header) throw new ParseError('not a SWF file', 0);
  const problems: string[] = [];
  const expected = header.fileLength - 8;
  let body: Uint8Array;
  if (header.compression === 'none') body = bytes.subarray(8);
  else if (header.compression === 'zlib') {
    try {
      // A sync flush returns what a cut-short stream holds instead of failing.
      body = zlib.inflateSync(bytes.subarray(8), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: maxOutput });
    } catch (err) {
      throw new ParseError(`the zlib data cannot be unpacked (${errorText(err)})`, 8);
    }
  } else {
    if (bytes.length < 17) throw new ParseError('the LZMA header is cut short', 8);
    if (expected <= 0) throw new ParseError(`the header gives an impossible size of ${header.fileLength} bytes`, 4);
    const compressedLength = ((bytes[8] as number) | ((bytes[9] as number) << 8) | ((bytes[10] as number) << 16) | ((bytes[11] as number) << 24)) >>> 0;
    if (compressedLength + 17 > bytes.length) problems.push(`The header says ${compressedLength} bytes of LZMA data follow; the file holds ${bytes.length - 17}.`);
    try {
      body = decodeLzma(parseLzmaProperties(bytes.subarray(12, 17)), bytes, 17, expected, { maxOutput }).data;
    } catch (err) {
      throw new ParseError(`the LZMA data cannot be unpacked (${errorText(err)})`, 17);
    }
  }
  if (body.length !== expected) {
    problems.push(`The header gives the unpacked size as ${header.fileLength} bytes; it is ${body.length + 8}${body.length < expected ? ': the file is cut short' : ''}.`);
  }
  const data = new Uint8Array(8 + body.length);
  data.set(bytes.subarray(0, 8));
  data[0] = header.scaleform ? 0x47 : 0x46; // the unpacked movie: "GFX" or "FWS"
  data.set(body, 8);
  return { header, data, problems };
}

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

export const TAG_NAMES: Readonly<Record<number, string>> = {
  0: 'End',
  1: 'ShowFrame',
  2: 'DefineShape',
  4: 'PlaceObject',
  5: 'RemoveObject',
  6: 'DefineBits',
  7: 'DefineButton',
  8: 'JPEGTables',
  9: 'SetBackgroundColor',
  10: 'DefineFont',
  11: 'DefineText',
  12: 'DoAction',
  13: 'DefineFontInfo',
  14: 'DefineSound',
  15: 'StartSound',
  17: 'DefineButtonSound',
  18: 'SoundStreamHead',
  19: 'SoundStreamBlock',
  20: 'DefineBitsLossless',
  21: 'DefineBitsJPEG2',
  22: 'DefineShape2',
  23: 'DefineButtonCxform',
  24: 'Protect',
  26: 'PlaceObject2',
  28: 'RemoveObject2',
  32: 'DefineShape3',
  33: 'DefineText2',
  34: 'DefineButton2',
  35: 'DefineBitsJPEG3',
  36: 'DefineBitsLossless2',
  37: 'DefineEditText',
  39: 'DefineSprite',
  41: 'ProductInfo',
  43: 'FrameLabel',
  45: 'SoundStreamHead2',
  46: 'DefineMorphShape',
  48: 'DefineFont2',
  56: 'ExportAssets',
  57: 'ImportAssets',
  58: 'EnableDebugger',
  59: 'DoInitAction',
  60: 'DefineVideoStream',
  61: 'VideoFrame',
  62: 'DefineFontInfo2',
  63: 'DebugID',
  64: 'EnableDebugger2',
  65: 'ScriptLimits',
  66: 'SetTabIndex',
  69: 'FileAttributes',
  70: 'PlaceObject3',
  71: 'ImportAssets2',
  72: 'DoABC (no name)',
  73: 'DefineFontAlignZones',
  74: 'CSMTextSettings',
  75: 'DefineFont3',
  76: 'SymbolClass',
  77: 'Metadata',
  78: 'DefineScalingGrid',
  82: 'DoABC',
  83: 'DefineShape4',
  84: 'DefineMorphShape2',
  86: 'DefineSceneAndFrameLabelData',
  87: 'DefineBinaryData',
  88: 'DefineFontName',
  89: 'StartSound2',
  90: 'DefineBitsJPEG4',
  91: 'DefineFont4',
  93: 'EnableTelemetry',
};

export const tagName = (code: number): string => TAG_NAMES[code] ?? `tag ${code}`;

export interface SwfTag {
  code: number;
  /** Where the tag's data starts in the unpacked movie, and its length. */
  start: number;
  length: number;
  /** The frame (from 1) the tag belongs to. */
  frame: number;
  /** For a tag inside a DefineSprite: the sprite's character id. */
  sprite?: number | undefined;
}

const CHARACTER_KINDS: Readonly<Record<number, string>> = {
  2: 'shape',
  22: 'shape',
  32: 'shape',
  83: 'shape',
  46: 'morph shape',
  84: 'morph shape',
  6: 'image',
  20: 'image',
  21: 'image',
  35: 'image',
  36: 'image',
  90: 'image',
  7: 'button',
  34: 'button',
  10: 'font',
  48: 'font',
  75: 'font',
  91: 'font',
  11: 'text',
  33: 'text',
  37: 'text',
  14: 'sound',
  39: 'sprite',
  60: 'video',
  87: 'binary data',
};

export interface SwfCharacter {
  id: number;
  kind: string;
  tag: SwfTag;
  /** The class or export name bound to it, if any. */
  name?: string | undefined;
  detail?: string | undefined;
}

export interface AbcClass {
  name: string;
  superName?: string | undefined;
  interfaces: string[];
  isInterface: boolean;
}

export interface SwfAbc {
  name: string;
  tag: SwfTag;
  lazy: boolean;
  version?: string | undefined;
  classes: AbcClass[];
  error?: string | undefined;
}

export interface SwfActions {
  tag: SwfTag;
  /** DoInitAction's sprite. */
  sprite?: number | undefined;
  actions: number;
  constants: string[];
  error?: string | undefined;
}

export interface SwfMovie {
  header: SwfHeader;
  data: Uint8Array;
  width: number;
  height: number;
  frameRate: number;
  frameCount: number;
  tags: SwfTag[];
  attributes?: { as3: boolean; network: boolean; metadata: boolean; gpu: boolean; directBlit: boolean } | undefined;
  background?: string | undefined;
  metadata?: string | undefined;
  product?: string | undefined;
  protect?: 'plain' | 'password' | undefined;
  debuggerEnabled: boolean;
  /** SymbolClass: character id to class (id 0 is the document class). */
  symbols: { id: number; name: string }[];
  exports: { id: number; name: string }[];
  imports: { url: string; names: string[] }[];
  labels: { frame: number; name: string }[];
  abc: SwfAbc[];
  actions: SwfActions[];
  characters: SwfCharacter[];
  jpegTables?: SwfTag | undefined;
  problems: string[];
}

class BitReader {
  private byte = 0;
  private left = 0;

  constructor(private readonly r: ByteReader) {}

  ub(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      if (this.left === 0) {
        this.byte = this.r.u8();
        this.left = 8;
      }
      this.left--;
      v = v * 2 + ((this.byte >> this.left) & 1);
    }
    return v;
  }

  sb(n: number): number {
    const v = this.ub(n);
    return n > 0 && v >= 2 ** (n - 1) ? v - 2 ** n : v;
  }
}

const MAX_SPRITE_DEPTH = 4;

function readTags(r: ByteReader, end: number, out: SwfTag[], problems: string[], sprite: number | undefined, depth: number): void {
  let frame = 1;
  while (r.pos + 2 <= end) {
    const codeAndLength = r.u16();
    const code = codeAndLength >> 6;
    let length = codeAndLength & 0x3f;
    if (length === 0x3f) {
      if (r.pos + 4 > end) {
        problems.push(`The ${tagName(code)} tag at byte ${r.pos - 2} is cut short.`);
        return;
      }
      length = r.u32();
    }
    const start = r.pos;
    if (start + length > end) {
      problems.push(`The ${tagName(code)} tag at byte ${start - 2} claims ${length} bytes; only ${end - start} are left, so the tag list stops there.`);
      return;
    }
    const tag: SwfTag = { code, start, length, frame, sprite };
    if (code === 0) return;
    out.push(tag);
    if (code === 1) frame++;
    if (code === 39 && length >= 4) {
      if (depth >= MAX_SPRITE_DEPTH) problems.push(`Sprites are nested more than ${MAX_SPRITE_DEPTH} deep at byte ${start}; the inner ones are not read.`);
      else {
        const id = (r.bytes[start] as number) | ((r.bytes[start + 1] as number) << 8);
        const inner = new ByteReader(r.bytes, start + 4);
        readTags(inner, start + length, out, problems, id, depth + 1);
      }
    }
    r.pos = start + length;
  }
  if (sprite === undefined && r.pos < end) problems.push(`The movie ends without an End tag (${end - r.pos} stray bytes).`);
}

const tagData = (data: Uint8Array, tag: SwfTag): Uint8Array => data.subarray(tag.start, tag.start + tag.length);
const tagReader = (data: Uint8Array, tag: SwfTag): ByteReader => new ByteReader(tagData(data, tag));

/** Parse an unpacked movie (see unpackSwf). A damaged tag adds a problem; it does not stop the rest. */
export function parseSwfData(swf: SwfData): SwfMovie {
  const { data, header } = swf;
  const problems = [...swf.problems];
  const r = new ByteReader(data, 8);
  const bits = new BitReader(r);
  const nbits = bits.ub(5);
  const [xMin, xMax, yMin, yMax] = [bits.sb(nbits), bits.sb(nbits), bits.sb(nbits), bits.sb(nbits)];
  const frameRate = r.u16() / 256;
  const frameCount = r.u16();
  const tags: SwfTag[] = [];
  readTags(r, data.length, tags, problems, undefined, 0);

  const movie: SwfMovie = {
    header,
    data,
    width: (xMax - xMin) / 20,
    height: (yMax - yMin) / 20,
    frameRate,
    frameCount,
    tags,
    debuggerEnabled: false,
    symbols: [],
    exports: [],
    imports: [],
    labels: [],
    abc: [],
    actions: [],
    characters: [],
    problems,
  };

  for (const tag of tags) {
    try {
      readTag(movie, tag);
    } catch (err) {
      problems.push(`The ${tagName(tag.code)} tag at byte ${tag.start} could not be read: ${errorText(err)}.`);
    }
  }

  const names = new Map<number, string>();
  for (const e of movie.exports) names.set(e.id, e.name);
  for (const s of movie.symbols) names.set(s.id, s.name);
  for (const c of movie.characters) c.name = names.get(c.id);
  return movie;
}

export function parseSwf(bytes: Uint8Array, maxOutput = SWF_MAX_UNPACKED): SwfMovie {
  return parseSwfData(unpackSwf(bytes, maxOutput));
}

function readTag(movie: SwfMovie, tag: SwfTag): void {
  const r = tagReader(movie.data, tag);
  switch (tag.code) {
    case 69: {
      const flags = r.u8();
      movie.attributes = { directBlit: !!(flags & 0x40), gpu: !!(flags & 0x20), metadata: !!(flags & 0x10), as3: !!(flags & 0x08), network: !!(flags & 0x01) };
      return;
    }
    case 9:
      movie.background = `#${[r.u8(), r.u8(), r.u8()].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      return;
    case 77:
      movie.metadata = r.cstring();
      return;
    case 24:
    case 58:
    case 64:
      if (tag.code === 24) movie.protect = tag.length > 2 ? 'password' : 'plain';
      else movie.debuggerEnabled = true;
      return;
    case 41: {
      const product = r.u32();
      r.u32(); // edition
      const major = r.u8();
      const minor = r.u8();
      const build = r.uint(8);
      const date = r.remaining >= 8 ? r.uint(8) : 0;
      const products: Record<number, string> = { 1: 'Macromedia Flex for J2EE', 2: 'Macromedia Flex for .NET', 3: 'Adobe Flex' };
      const when = date > 0 && date < 8.64e15 ? `, compiled ${new Date(date).toISOString().slice(0, 10)}` : '';
      movie.product = `${products[product] ?? `product ${product}`} ${major}.${minor}.${build}${when}`;
      return;
    }
    case 76:
    case 56: {
      const n = r.u16();
      const list = tag.code === 76 ? movie.symbols : movie.exports;
      for (let i = 0; i < n; i++) list.push({ id: r.u16(), name: r.cstring() });
      return;
    }
    case 57:
    case 71: {
      const url = r.cstring();
      if (tag.code === 71) r.skip(2);
      const n = r.u16();
      const names: string[] = [];
      for (let i = 0; i < n; i++) {
        r.u16();
        names.push(r.cstring());
      }
      movie.imports.push({ url, names });
      return;
    }
    case 43:
      movie.labels.push({ frame: tag.frame, name: r.cstring() });
      return;
    case 8:
      if (tag.sprite === undefined) movie.jpegTables = tag;
      return;
    case 82:
    case 72: {
      const lazy = tag.code === 82 ? (r.u32() & 1) === 1 : false;
      const name = tag.code === 82 ? r.cstring() : '';
      const abc: SwfAbc = { name, tag, lazy, classes: [] };
      movie.abc.push(abc);
      try {
        const parsed = parseAbc(r.take(r.remaining));
        abc.version = parsed.version;
        abc.classes = parsed.classes;
      } catch (err) {
        abc.error = errorText(err);
      }
      return;
    }
    case 12:
    case 59: {
      const sprite = tag.code === 59 ? r.u16() : undefined;
      movie.actions.push({ tag, sprite, ...scanActions(r.take(r.remaining)) });
      return;
    }
    default:
      break;
  }
  const kind = CHARACTER_KINDS[tag.code];
  if (kind) {
    const id = r.u16();
    movie.characters.push({ id, kind, tag, detail: characterDetail(movie, tag, r) });
  } else if (tag.code === 88 || tag.code === 13 || tag.code === 62) {
    // Names for fonts defined earlier.
    const id = r.u16();
    const name = tag.code === 88 ? r.cstring() : decodeText(r.take(r.u8()));
    const font = movie.characters.find((c) => c.id === id && c.kind === 'font');
    if (font && name) font.detail = `"${printable(name.replace(/\0+$/, ''))}"${font.detail ? `, ${font.detail}` : ''}`;
  }
}

const SOUND_FORMATS: Readonly<Record<number, string>> = {
  0: 'uncompressed',
  1: 'ADPCM',
  2: 'MP3',
  3: 'uncompressed',
  4: 'Nellymoser 16 kHz',
  5: 'Nellymoser 8 kHz',
  6: 'Nellymoser',
  11: 'Speex',
};
const SOUND_RATES = [5512, 11025, 22050, 44100] as const;

/** What a character is, in a few words. `r` is just past the character id. */
function characterDetail(movie: SwfMovie, tag: SwfTag, r: ByteReader): string | undefined {
  switch (tag.code) {
    case 48:
    case 75: {
      r.u8();
      r.u8();
      const name = decodeText(r.take(r.u8())).replace(/\0+$/, '');
      return name ? `"${printable(name)}"` : undefined;
    }
    case 91: {
      r.u8();
      const name = r.cstring();
      return name ? `"${printable(name)}"` : undefined;
    }
    case 20:
    case 36: {
      const format = r.u8();
      return `${r.u16()} x ${r.u16()} bitmap (${format === 3 ? '8-bit palette' : format === 4 ? '15-bit' : '32-bit'})`;
    }
    case 6:
    case 21:
    case 35:
    case 90: {
      const image = imageBytes(movie, tag);
      return `${sniff(image.bytes).label}, ${image.bytes.length} bytes${image.alpha ? ', with a separate alpha channel' : ''}`;
    }
    case 14: {
      const flags = r.u8();
      const samples = r.u32();
      const format = flags >> 4;
      return `${SOUND_FORMATS[format] ?? `format ${format}`}, ${SOUND_RATES[(flags >> 2) & 3]} Hz, ${flags & 2 ? 16 : 8}-bit ${flags & 1 ? 'stereo' : 'mono'}, ${samples} samples`;
    }
    case 39:
      return `${r.u16()} frame(s)`;
    case 87: {
      r.u32();
      const bytes = r.take(r.remaining);
      const s = sniff(bytes);
      const entropy = bytes.length >= 1024 && s.ext === 'bin' ? shannon(bytes) : 0;
      return `${bytes.length} bytes, ${s.label}${entropy >= 7.5 ? ` (entropy ${entropy.toFixed(2)} bits per byte: encrypted or compressed)` : ''}`;
    }
    case 60:
      return `${r.u16()} frames, ${r.u16()} x ${r.u16()}`;
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// ActionScript 3 (ABC) and ActionScript 1/2 (actions)
// ---------------------------------------------------------------------------

/** Class names from an ABC block: the constant pool, methods and metadata are read only to reach the instances. */
export function parseAbc(bytes: Uint8Array): { version: string; classes: AbcClass[] } {
  const r = new ByteReader(bytes);
  const u30 = (): number => {
    let v = 0;
    for (let i = 0; i < 5; i++) {
      const b = r.u8();
      v += (b & 0x7f) * 2 ** (7 * i);
      if (b < 0x80) break;
    }
    return v % 0x1_0000_0000;
  };
  const count = (what: string): number => {
    const n = u30();
    if (n > r.remaining + 1) r.fail(`${n} ${what} cannot fit in the block`);
    return n;
  };
  const minor = r.u16();
  const major = r.u16();
  for (let n = count('integers'), i = 1; i < n; i++) u30();
  for (let n = count('unsigned integers'), i = 1; i < n; i++) u30();
  const doubles = count('numbers');
  if (doubles > 1) r.skip(8 * (doubles - 1), 'numbers');
  const strings: string[] = [''];
  for (let n = count('strings'), i = 1; i < n; i++) strings.push(decodeText(r.take(u30(), 'a string')));
  const namespaces: { kind: number; name: number }[] = [{ kind: 0, name: 0 }];
  for (let n = count('namespaces'), i = 1; i < n; i++) namespaces.push({ kind: r.u8(), name: u30() });
  for (let n = count('namespace sets'), i = 1; i < n; i++) for (let c = u30(), j = 0; j < c; j++) u30();
  type Multiname = { ns?: number; name?: number; base?: number; params?: number[] };
  const multinames: Multiname[] = [{}];
  for (let n = count('names'), i = 1; i < n; i++) {
    const kind = r.u8();
    switch (kind) {
      case 0x07:
      case 0x0d:
        multinames.push({ ns: u30(), name: u30() });
        break;
      case 0x0f:
      case 0x10:
        multinames.push({ name: u30() });
        break;
      case 0x11:
      case 0x12:
        multinames.push({});
        break;
      case 0x09:
      case 0x0e: {
        const name = u30();
        u30();
        multinames.push({ name });
        break;
      }
      case 0x1b:
      case 0x1c:
        u30();
        multinames.push({});
        break;
      case 0x1d: {
        const base = u30();
        const params: number[] = [];
        for (let c = u30(), j = 0; j < c; j++) params.push(u30());
        multinames.push({ base, params });
        break;
      }
      default:
        r.fail(`unknown name kind 0x${kind.toString(16)}`);
    }
  }
  const nameOf = (index: number, depth = 0): string => {
    const m = multinames[index];
    if (!m || index === 0) return '*';
    if (m.base !== undefined) return depth > 8 ? '?' : `${nameOf(m.base, depth + 1)}.<${(m.params ?? []).map((p) => nameOf(p, depth + 1)).join(', ')}>`;
    const local = strings[m.name ?? 0] ?? '';
    const ns = m.ns !== undefined ? namespaces[m.ns] : undefined;
    // Package namespaces (public 0x16, internal 0x17) carry the package name.
    const pkg = ns && (ns.kind === 0x16 || ns.kind === 0x17) ? (strings[ns.name] ?? '') : '';
    return pkg ? `${pkg}.${local}` : local;
  };

  for (let n = count('methods'), i = 0; i < n; i++) {
    const params = u30();
    u30();
    for (let j = 0; j < params; j++) u30();
    u30();
    const flags = r.u8();
    if (flags & 0x08) {
      for (let c = u30(), j = 0; j < c; j++) {
        u30();
        r.u8();
      }
    }
    if (flags & 0x80) for (let j = 0; j < params; j++) u30();
  }
  for (let n = count('metadata entries'), i = 0; i < n; i++) {
    u30();
    for (let c = u30() * 2, j = 0; j < c; j++) u30();
  }
  const skipTraits = (): void => {
    for (let c = u30(), j = 0; j < c; j++) {
      u30();
      const kind = r.u8();
      switch (kind & 0x0f) {
        case 0:
        case 6: {
          u30();
          u30();
          if (u30() !== 0) r.u8();
          break;
        }
        case 1:
        case 2:
        case 3:
        case 4:
        case 5:
          u30();
          u30();
          break;
        default:
          r.fail(`unknown trait kind ${kind & 0x0f}`);
      }
      if ((kind >> 4) & 0x04) for (let m = u30(), k = 0; k < m; k++) u30();
    }
  };
  const classes: AbcClass[] = [];
  for (let n = count('classes'), i = 0; i < n; i++) {
    const name = nameOf(u30());
    const superIndex = u30();
    const flags = r.u8();
    if (flags & 0x08) u30();
    const interfaces: string[] = [];
    for (let c = u30(), j = 0; j < c; j++) interfaces.push(nameOf(u30()));
    u30();
    skipTraits();
    classes.push({ name, superName: superIndex ? nameOf(superIndex) : undefined, interfaces, isInterface: (flags & 0x04) !== 0 });
  }
  return { version: `${major}.${minor}`, classes };
}

/** Count the actions of an ActionScript 1/2 block and collect its constant pool. */
export function scanActions(bytes: Uint8Array): { actions: number; constants: string[]; error?: string } {
  const r = new ByteReader(bytes);
  let actions = 0;
  const constants: string[] = [];
  try {
    while (!r.atEnd) {
      const code = r.u8();
      if (code === 0) break;
      actions++;
      if (code >= 0x80) {
        const data = r.take(r.u16(), 'an action');
        if (code === 0x88 && data.length >= 2) {
          const cr = new ByteReader(data);
          for (let n = cr.u16(), i = 0; i < n && !cr.atEnd; i++) constants.push(cr.cstring());
        }
      }
    }
    return { actions, constants };
  } catch (err) {
    return { actions, constants, error: errorText(err) };
  }
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

/** What a blob of bytes is, from its first bytes. */
export function sniff(b: Uint8Array): { ext: string; label: string } {
  const at = (s: string, o = 0): boolean => b.length >= o + s.length && [...s].every((ch, i) => b[o + i] === ch.charCodeAt(0));
  if (swfHeader(b)) return { ext: 'swf', label: `a Flash movie (${String.fromCharCode(b[0] as number, b[1] as number, b[2] as number)})` };
  if (b[0] === 0xff && b[1] === 0xd8) return { ext: 'jpg', label: 'JPEG' };
  if (at('\x89PNG')) return { ext: 'png', label: 'PNG' };
  if (at('GIF8')) return { ext: 'gif', label: 'GIF' };
  if (at('PK\x03\x04')) return { ext: 'zip', label: 'a ZIP archive' };
  if (at('MZ')) return { ext: 'exe', label: 'a Windows program' };
  if (at('ID3') || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0)) return { ext: 'mp3', label: 'MP3 audio' };
  if (at('<?xml') || at('\xef\xbb\xbf<?xml')) return { ext: 'xml', label: 'XML' };
  if (b[0] === 0x7b) return { ext: 'json', label: 'text or JSON' };
  if (b[0] === 0x1f && b[1] === 0x8b) return { ext: 'gz', label: 'gzip data' };
  if (b[0] === 0x78 && ((0x78 << 8) | (b[1] ?? 0)) % 31 === 0) return { ext: 'zlib', label: 'zlib data' };
  return { ext: 'bin', label: 'unknown data' };
}

function shannon(b: Uint8Array): number {
  const counts = new Array<number>(256).fill(0);
  for (const v of b) counts[v] = (counts[v] ?? 0) + 1;
  let h = 0;
  for (const c of counts) {
    if (c) {
      const p = c / b.length;
      h -= p * Math.log2(p);
    }
  }
  return h;
}

/** Before SWF 8, JPEG data could start with an extra EOI+SOI pair (FF D9 FF D8). */
function fixJpeg(b: Uint8Array): Uint8Array {
  return b[0] === 0xff && b[1] === 0xd9 && b[2] === 0xff && b[3] === 0xd8 ? b.subarray(4) : b;
}

/** The encoded image inside a DefineBits* tag: JPEG, PNG or GIF. */
function imageBytes(movie: SwfMovie, tag: SwfTag): { bytes: Uint8Array; alpha: boolean } {
  const d = tagData(movie.data, tag);
  const u32 = (o: number): number => ((d[o] as number) | ((d[o + 1] as number) << 8) | ((d[o + 2] as number) << 16) | ((d[o + 3] as number) << 24)) >>> 0;
  switch (tag.code) {
    case 6: {
      const image = fixJpeg(d.subarray(2));
      const tables = movie.jpegTables ? fixJpeg(tagData(movie.data, movie.jpegTables)) : undefined;
      // DefineBits holds the image without its tables; join them: tables minus EOI, image minus SOI.
      if (tables && tables.length > 4 && image[0] === 0xff && image[1] === 0xd8) {
        const out = new Uint8Array(tables.length - 2 + image.length - 2);
        out.set(tables.subarray(0, tables.length - 2));
        out.set(image.subarray(2), tables.length - 2);
        return { bytes: out, alpha: false };
      }
      return { bytes: image, alpha: false };
    }
    case 21:
      return { bytes: fixJpeg(d.subarray(2)), alpha: false };
    case 35:
    case 90: {
      const header = tag.code === 35 ? 6 : 8;
      const size = Math.min(u32(2), Math.max(0, d.length - header));
      return { bytes: fixJpeg(d.subarray(header, header + size)), alpha: header + size < d.length };
    }
    default:
      return { bytes: new Uint8Array(0), alpha: false };
  }
}

const MAX_PIXELS = 64 * 1024 * 1024;

/** DefineBitsLossless (1 or 2) to RGBA pixels. */
export function decodeLossless(tagBytes: Uint8Array, v2: boolean): { width: number; height: number; rgba: Uint8Array } {
  const r = new ByteReader(tagBytes);
  r.u16();
  const format = r.u8();
  const width = r.u16();
  const height = r.u16();
  if (width * height > MAX_PIXELS) r.fail(`a ${width} x ${height} bitmap is too large`);
  const colors = format === 3 ? r.u8() + 1 : 0;
  const raw = zlib.inflateSync(r.take(r.remaining), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: width * height * 4 + 1024 + 4 * height });
  const rgba = new Uint8Array(width * height * 4);
  const put = (i: number, red: number, green: number, blue: number, a: number): void => {
    // Version 2 stores premultiplied alpha.
    const k = v2 && a > 0 && a < 255 ? 255 / a : 1;
    rgba[i] = Math.min(255, Math.round(red * k));
    rgba[i + 1] = Math.min(255, Math.round(green * k));
    rgba[i + 2] = Math.min(255, Math.round(blue * k));
    rgba[i + 3] = a;
  };
  const need = (n: number): void => {
    if (raw.length < n) throw new ParseError(`the bitmap data holds ${raw.length} bytes, ${n} are needed`, 0);
  };
  if (format === 3) {
    const entry = v2 ? 4 : 3;
    const table = colors * entry;
    const stride = (width + 3) & ~3;
    need(table + stride * (height - 1) + width);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = raw[table + y * stride + x] as number;
        const o = idx * entry;
        if (idx < colors) put((y * width + x) * 4, raw[o] as number, raw[o + 1] as number, raw[o + 2] as number, v2 ? (raw[o + 3] as number) : 255);
      }
    }
  } else if (format === 4 && !v2) {
    const stride = (width * 2 + 3) & ~3;
    need(stride * (height - 1) + width * 2);
    const five = (v: number): number => (v << 3) | (v >> 2);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = y * stride + x * 2;
        const pix = ((raw[o] as number) << 8) | (raw[o + 1] as number);
        put((y * width + x) * 4, five((pix >> 10) & 31), five((pix >> 5) & 31), five(pix & 31), 255);
      }
    }
  } else if (format === 5) {
    need(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const o = i * 4;
      put(o, raw[o + 1] as number, raw[o + 2] as number, raw[o + 3] as number, v2 ? (raw[o] as number) : 255);
    }
  } else {
    r.fail(`bitmap format ${format} is not defined`);
  }
  return { width, height, rgba };
}

/** A WAV header around uncompressed SWF sound samples. */
function wav(samples: Uint8Array, rate: number, bits: number, channels: number): Uint8Array {
  const out = Buffer.alloc(44 + samples.length);
  out.write('RIFF', 0, 'latin1');
  out.writeUInt32LE(36 + samples.length, 4);
  out.write('WAVEfmt ', 8, 'latin1');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE((rate * channels * bits) / 8, 28);
  out.writeUInt16LE((channels * bits) / 8, 32);
  out.writeUInt16LE(bits, 34);
  out.write('data', 36, 'latin1');
  out.writeUInt32LE(samples.length, 40);
  out.set(samples, 44);
  return out;
}

export interface SwfAsset {
  /** Relative path, "/" separated, under "assets/". */
  path: string;
  data: Uint8Array;
  character: SwfCharacter;
}

const safeName = (s: string): string =>
  s
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 80);

function assetPath(folder: string, c: SwfCharacter, ext: string): string {
  const name = c.name ? safeName(c.name) : '';
  return `assets/${folder}/${c.id}${name ? `-${name}` : ''}.${ext}`;
}

/**
 * The embedded files that can be written as they are: binary data, JPEG/PNG/GIF
 * images, bitmaps (as PNG), MP3 and uncompressed sounds (as WAV). Shapes, fonts and
 * other sound formats need FFDec's renderers and are listed only.
 */
export function extractSwfAssets(movie: SwfMovie, maxTotal = 1024 * 1024 * 1024): { assets: SwfAsset[]; skipped: string[] } {
  const assets: SwfAsset[] = [];
  const skipped: string[] = [];
  let total = 0;
  for (const c of movie.characters) {
    const d = tagData(movie.data, c.tag);
    let item: { folder: string; ext: string; data: Uint8Array } | undefined;
    try {
      switch (c.tag.code) {
        case 87: {
          const bytes = d.subarray(6);
          item = { folder: 'binary', ext: sniff(bytes).ext, data: bytes };
          break;
        }
        case 6:
        case 21:
        case 35:
        case 90: {
          const image = imageBytes(movie, c.tag);
          if (image.bytes.length > 0) item = { folder: 'images', ext: sniff(image.bytes).ext === 'bin' ? 'jpg' : sniff(image.bytes).ext, data: image.bytes };
          break;
        }
        case 20:
        case 36: {
          const bitmap = decodeLossless(d, c.tag.code === 36);
          item = { folder: 'images', ext: 'png', data: encodePng(bitmap.width, bitmap.height, bitmap.rgba) };
          break;
        }
        case 14: {
          const flags = d[2] as number;
          const format = flags >> 4;
          const samples = d.subarray(7);
          if (format === 2) item = { folder: 'sounds', ext: 'mp3', data: samples.subarray(2) };
          else if (format === 0 || format === 3) item = { folder: 'sounds', ext: 'wav', data: wav(samples, SOUND_RATES[(flags >> 2) & 3] ?? 44100, flags & 2 ? 16 : 8, flags & 1 ? 2 : 1) };
          else skipped.push(`sound ${c.id} (${SOUND_FORMATS[format] ?? `format ${format}`}) is not written: only MP3 and uncompressed sounds are`);
          break;
        }
        default:
          break;
      }
    } catch (err) {
      skipped.push(`${c.kind} ${c.id} could not be written: ${errorText(err)}`);
    }
    if (!item) continue;
    if (total + item.data.length > maxTotal) {
      skipped.push(`${c.kind} ${c.id} is not written: the assets would pass ${maxTotal} bytes`);
      continue;
    }
    total += item.data.length;
    assets.push({ path: assetPath(item.folder, c, item.ext), data: item.data, character: c });
  }
  return { assets, skipped };
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

/** A name as it can be shown: control characters and lone surrogates escaped. */
export function printable(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f\ud800-\udfff�]/gu, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;

/** Class names that no compiler would make: the work of an obfuscator. */
export function obfuscatedNames(movie: SwfMovie): string[] {
  const names = movie.abc.flatMap((a) => a.classes.map((c) => c.name)).concat(movie.symbols.map((s) => s.name));
  return names.filter((n) => n && !IDENTIFIER.test(n));
}

export function documentClass(movie: SwfMovie): string | undefined {
  return movie.symbols.find((s) => s.id === 0)?.name;
}

export function swfSummary(movie: SwfMovie): { as: '3' | '1/2' | 'none'; classes: number } {
  const classes = movie.abc.reduce((n, a) => n + a.classes.length, 0);
  const as3 = movie.abc.length > 0 || movie.attributes?.as3 === true;
  return { as: as3 ? '3' : movie.actions.length > 0 ? '1/2' : 'none', classes };
}

export function swfListing(movie: SwfMovie, opts: { fileName: string; assets?: SwfAsset[]; skipped?: string[] }): string {
  const h = movie.header;
  const out: string[] = [];
  const kind = h.scaleform ? 'Scaleform GFx movie' : 'Flash movie';
  out.push(`-- ${kind} listing of ${opts.fileName}, written by Decompilator`);
  out.push(`-- ${h.compression === 'none' ? 'Uncompressed' : h.compression === 'zlib' ? 'zlib-compressed' : 'LZMA-compressed'} (${h.signature}), SWF version ${h.version}, ${movie.data.length} bytes unpacked`);
  out.push(`-- Stage ${movie.width} x ${movie.height} px, ${movie.frameRate} fps, ${movie.frameCount} frame(s)${movie.background ? `, background ${movie.background}` : ''}`);
  const summary = swfSummary(movie);
  const attrs = movie.attributes;
  const flags = attrs ? [attrs.network ? 'network access' : 'local file access', attrs.gpu ? 'GPU' : '', attrs.directBlit ? 'direct blit' : ''].filter(Boolean).join(', ') : '';
  out.push(`-- ${summary.as === 'none' ? 'No ActionScript' : `ActionScript ${summary.as}`}${flags ? `; sandbox: ${flags}` : ''}`);
  if (movie.product) out.push(`-- Made with ${movie.product}`);
  if (movie.protect) out.push(`-- Protect tag${movie.protect === 'password' ? ' with a password hash' : ''}: the author asked editors not to import this movie. It does not stop decompilation.`);
  if (movie.debuggerEnabled) out.push('-- The movie allows a remote debugger to connect (EnableDebugger).');
  const odd = obfuscatedNames(movie);
  if (odd.length) {
    out.push(`-- ${odd.length} class name(s) are not valid identifiers: an obfuscator renamed them (secureSWF, DoSWF and others do).`);
    out.push('--   The names cannot be recovered; FFDec writes them as §…§.');
  }
  out.push('');

  if (movie.abc.length) {
    out.push('-- ActionScript 3 (DoABC)');
    const doc = documentClass(movie);
    for (const a of movie.abc) {
      out.push(`  ${a.name ? `"${printable(a.name)}"` : '(unnamed)'}${a.tag.sprite !== undefined ? ` in sprite ${a.tag.sprite}` : ''}, frame ${a.tag.frame}: ${a.tag.length} bytes${a.version ? `, ABC ${a.version}` : ''}, ${a.classes.length} class(es)${a.lazy ? ', lazy initialisation' : ''}`);
      if (a.error) out.push(`    the block could not be read in full: ${a.error}`);
      for (const c of a.classes) {
        const ext = c.superName && c.superName !== 'Object' ? ` extends ${printable(c.superName)}` : '';
        const impl = c.interfaces.length ? ` ${c.isInterface ? 'extends' : 'implements'} ${c.interfaces.map(printable).join(', ')}` : '';
        out.push(`    ${c.isInterface ? 'interface' : 'class'} ${printable(c.name)}${ext}${impl}${c.name === doc ? '   (document class)' : ''}`);
      }
    }
    out.push('');
  }
  if (movie.actions.length) {
    out.push('-- ActionScript 1/2 (DoAction, DoInitAction)');
    for (const a of movie.actions) {
      const where = a.sprite !== undefined ? `init of sprite ${a.sprite}` : `${a.tag.sprite !== undefined ? `sprite ${a.tag.sprite}, ` : ''}frame ${a.tag.frame}`;
      out.push(`  ${where}: ${a.actions} action(s), ${a.tag.length} bytes${a.error ? `; stopped early: ${a.error}` : ''}`);
      if (a.constants.length) {
        const shown = a.constants.slice(0, 20).map((c) => JSON.stringify(printable(c)));
        out.push(`    constants: ${shown.join(', ')}${a.constants.length > 20 ? `, … (${a.constants.length} in all)` : ''}`);
      }
    }
    out.push('');
  }
  if (movie.symbols.length || movie.exports.length) {
    out.push('-- Symbols (SymbolClass, ExportAssets)');
    for (const s of movie.symbols) out.push(`  ${String(s.id).padStart(5)}  class ${printable(s.name)}`);
    for (const s of movie.exports) out.push(`  ${String(s.id).padStart(5)}  export ${printable(s.name)}`);
    out.push('');
  }
  for (const i of movie.imports) out.push(`-- Imports from ${printable(i.url)}: ${i.names.map(printable).join(', ')}`);
  if (movie.labels.length) out.push(`-- Frame labels: ${movie.labels.map((l) => `${l.frame} "${printable(l.name)}"`).join(', ')}`, '');

  if (movie.characters.length) {
    out.push('-- Characters');
    const written = new Map((opts.assets ?? []).map((a): [SwfCharacter, string] => [a.character, a.path]));
    for (const c of movie.characters) {
      const file = written.get(c);
      const parts = [c.kind.padEnd(12), c.name ? printable(c.name) : '', c.detail ?? '', file ? `-> ${file}` : ''].filter(Boolean);
      out.push(`  ${String(c.id).padStart(5)}  ${parts.join('  ')}`);
    }
    out.push('');
  }
  if (opts.skipped?.length) {
    out.push('-- Not written');
    for (const s of opts.skipped) out.push(`  ${s}`);
    out.push('');
  }

  const counts = new Map<string, number>();
  for (const t of movie.tags) counts.set(tagName(t.code), (counts.get(tagName(t.code)) ?? 0) + 1);
  out.push('-- Tags');
  for (const [name, n] of [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) out.push(`  ${String(n).padStart(6)}  ${name}`);
  out.push('');
  if (movie.metadata) out.push('-- Metadata', movie.metadata.slice(0, 4000), '');
  if (movie.problems.length) {
    out.push('-- Problems');
    for (const p of movie.problems) out.push(`  ${p}`);
    out.push('');
  }
  return out.join('\n');
}
