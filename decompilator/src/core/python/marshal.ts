/**
 * A reader for CPython's marshal format: the body of a .pyc file, the table of
 * contents of a PyInstaller PYZ archive, the scripts py2exe keeps in a resource.
 * Python 2.3 to 3.14.
 *
 * It only reads data; nothing is ever run. Every length is checked against the bytes
 * that are left, and nesting depth and object count are limited, so hostile input
 * fails with a MarshalError instead of exhausting memory.
 */

export class MarshalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarshalError';
  }
}

export interface PyVersion {
  readonly major: number;
  readonly minor: number;
}

export interface PyCode {
  readonly argcount: number;
  readonly posonlyargcount: number;
  readonly kwonlyargcount: number;
  readonly flags: number;
  readonly bytecode: Uint8Array;
  readonly consts: readonly PyObject[];
  readonly names: readonly string[];
  /** Local variable names: co_varnames, or co_localsplusnames from 3.11. */
  readonly varnames: readonly string[];
  readonly filename: string;
  readonly name: string;
  /** co_qualname (3.11 and later). */
  readonly qualname: string | undefined;
  readonly firstlineno: number;
}

export type PyObject =
  | { readonly t: 'none' }
  | { readonly t: 'ellipsis' }
  | { readonly t: 'stopiteration' }
  | { readonly t: 'bool'; readonly v: boolean }
  | { readonly t: 'int'; readonly v: number | bigint }
  | { readonly t: 'float'; readonly v: number }
  | { readonly t: 'complex'; readonly re: number; readonly im: number }
  | { readonly t: 'str'; readonly v: string }
  | { readonly t: 'bytes'; readonly v: Uint8Array }
  | { readonly t: 'tuple' | 'list' | 'set' | 'frozenset'; readonly items: readonly PyObject[] }
  | { readonly t: 'dict'; readonly entries: readonly (readonly [PyObject, PyObject])[] }
  | { readonly t: 'slice'; readonly start: PyObject; readonly stop: PyObject; readonly step: PyObject }
  | { readonly t: 'code'; readonly code: PyCode };

export interface MarshalLimits {
  /** Containers inside containers. CPython itself stops at 2000. */
  maxDepth: number;
  /** Objects in one load. */
  maxObjects: number;
}

export const DEFAULT_MARSHAL_LIMITS: MarshalLimits = { maxDepth: 1000, maxObjects: 20_000_000 };

const FLAG_REF = 0x80;
const NONE: PyObject = { t: 'none' };
const utf8Decoder = new TextDecoder('utf-8');

/** The text of a str, or of a bytes object (Python 2 names), else undefined. */
export function pyText(o: PyObject | undefined): string | undefined {
  if (!o) return undefined;
  if (o.t === 'str') return o.v;
  if (o.t === 'bytes') return utf8Decoder.decode(o.v);
  return undefined;
}

/** A number from an int object, if it fits. */
export function pyNumber(o: PyObject | undefined): number | undefined {
  if (!o || o.t !== 'int') return undefined;
  return typeof o.v === 'number' ? o.v : o.v >= BigInt(Number.MIN_SAFE_INTEGER) && o.v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(o.v) : undefined;
}

/** The items of a tuple or list, else undefined. */
export function pySequence(o: PyObject | undefined): readonly PyObject[] | undefined {
  return o && (o.t === 'tuple' || o.t === 'list') ? o.items : undefined;
}

/**
 * Read one object. `version` decides how code objects are laid out and how strings
 * are typed; the rest of the format is the same for every version.
 */
export function loads(bytes: Uint8Array, version: PyVersion, limits: MarshalLimits = DEFAULT_MARSHAL_LIMITS): PyObject {
  return new MarshalReader(bytes, version, limits).object();
}

/** Like `loads`, and also says where the object ended. */
export function loadsAt(bytes: Uint8Array, offset: number, version: PyVersion, limits: MarshalLimits = DEFAULT_MARSHAL_LIMITS): { value: PyObject; end: number } {
  const r = new MarshalReader(bytes, version, limits);
  r.pos = offset;
  const value = r.object();
  return { value, end: r.pos };
}

/** Read a code object (the body of a .pyc after its header). */
export function loadCode(bytes: Uint8Array, version: PyVersion, limits?: MarshalLimits): PyCode {
  const o = loads(bytes, version, limits);
  if (o.t !== 'code') throw new MarshalError(`expected a code object, found ${o.t}`);
  return o.code;
}

class MarshalReader {
  pos = 0;
  private readonly view: DataView;
  private readonly refs: (PyObject | undefined)[] = [];
  /** Python 2 interned strings, referenced by TYPE_STRINGREF. */
  private readonly interned: PyObject[] = [];
  private depth = 0;
  private count = 0;
  private readonly py3: boolean;

  constructor(
    private readonly b: Uint8Array,
    private readonly v: PyVersion,
    private readonly limits: MarshalLimits,
  ) {
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    this.py3 = v.major >= 3;
  }

  private fail(message: string): never {
    throw new MarshalError(`${message} (at byte ${this.pos})`);
  }

  private need(n: number): void {
    if (n < 0 || this.pos + n > this.b.length) this.fail(`truncated data: ${n} more byte(s) needed`);
  }

  private u8(): number {
    this.need(1);
    return this.b[this.pos++] ?? 0;
  }

  private i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  private f64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  /** A length that must fit in what is left (each element takes at least `unit` bytes). */
  private length(n: number, unit: number): number {
    if (n < 0) this.fail(`negative length ${n}`);
    if (n * unit > this.b.length - this.pos) this.fail(`length ${n} is larger than the data`);
    return n;
  }

  private take(n: number): Uint8Array {
    this.length(n, 1);
    const out = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  private ascii(n: number): string {
    const raw = this.take(n);
    let s = '';
    for (let i = 0; i < raw.length; i += 8192) s += String.fromCharCode(...raw.subarray(i, i + 8192));
    return s;
  }

  private floatText(): number {
    const n = this.u8();
    const text = this.ascii(n).trim().toLowerCase();
    if (text === 'inf' || text === '+inf') return Infinity;
    if (text === '-inf') return -Infinity;
    if (text === 'nan' || text === '-nan') return NaN;
    const v = Number(text);
    if (Number.isNaN(v)) this.fail(`bad float "${text}"`);
    return v;
  }

  object(): PyObject {
    if (++this.count > this.limits.maxObjects) this.fail(`more than ${this.limits.maxObjects} objects`);
    if (++this.depth > this.limits.maxDepth) this.fail(`nested more than ${this.limits.maxDepth} levels deep`);
    try {
      return this.read();
    } finally {
      this.depth--;
    }
  }

  private read(): PyObject {
    const code = this.u8();
    const flag = (code & FLAG_REF) !== 0;
    const type = String.fromCharCode(code & ~FLAG_REF);
    // A flagged object takes the next reference slot before its contents are read,
    // as CPython does, so references inside it number the same way.
    let slot = -1;
    if (flag) {
      slot = this.refs.length;
      this.refs.push(undefined);
    }
    const done = (o: PyObject): PyObject => {
      if (slot >= 0) this.refs[slot] = o;
      return o;
    };

    switch (type) {
      case '0':
        return this.fail('unexpected NULL object');
      case 'N':
        return done(NONE);
      case 'F':
        return done({ t: 'bool', v: false });
      case 'T':
        return done({ t: 'bool', v: true });
      case 'S':
        return done({ t: 'stopiteration' });
      case '.':
        return done({ t: 'ellipsis' });
      case 'i':
        return done({ t: 'int', v: this.i32() });
      case 'I': {
        this.need(8);
        const v = this.view.getBigInt64(this.pos, true);
        this.pos += 8;
        return done({ t: 'int', v: v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v });
      }
      case 'l':
        return done({ t: 'int', v: this.long() });
      case 'f':
        return done({ t: 'float', v: this.floatText() });
      case 'g':
        return done({ t: 'float', v: this.f64() });
      case 'x': {
        const re = this.floatText();
        return done({ t: 'complex', re, im: this.floatText() });
      }
      case 'y': {
        const re = this.f64();
        return done({ t: 'complex', re, im: this.f64() });
      }
      case 's':
        return done({ t: 'bytes', v: this.take(this.i32()) });
      case 't': {
        const data = this.take(this.i32());
        // Python 2: an interned byte string, numbered for TYPE_STRINGREF. Python 3: interned text.
        if (!this.py3) {
          const o: PyObject = { t: 'bytes', v: data };
          this.interned.push(o);
          return done(o);
        }
        return done({ t: 'str', v: utf8Decoder.decode(data) });
      }
      case 'R': {
        const i = this.i32();
        const o = this.interned[i];
        if (!o) this.fail(`string reference ${i} is out of range`);
        return done(o);
      }
      case 'u':
        return done({ t: 'str', v: utf8Decoder.decode(this.take(this.i32())) });
      case 'a':
      case 'A':
        return done({ t: 'str', v: this.ascii(this.i32()) });
      case 'z':
      case 'Z':
        return done({ t: 'str', v: this.ascii(this.u8()) });
      case '(':
      case '[':
      case '<':
      case '>':
      case ')': {
        const n = type === ')' ? this.u8() : this.length(this.i32(), 1);
        const kind = type === '[' ? 'list' : type === '<' ? 'set' : type === '>' ? 'frozenset' : 'tuple';
        const items: PyObject[] = [];
        const o: PyObject = { t: kind, items };
        if (slot >= 0) this.refs[slot] = o;
        for (let i = 0; i < n; i++) items.push(this.object());
        return o;
      }
      case '{': {
        const entries: [PyObject, PyObject][] = [];
        const o: PyObject = { t: 'dict', entries };
        if (slot >= 0) this.refs[slot] = o;
        for (;;) {
          this.need(1);
          if (this.b[this.pos] === 0x30) {
            this.pos++;
            break;
          }
          const key = this.object();
          entries.push([key, this.object()]);
        }
        return o;
      }
      case ':': {
        const start = this.object();
        const stop = this.object();
        return done({ t: 'slice', start, stop, step: this.object() });
      }
      case 'r': {
        const i = this.i32();
        const o = i >= 0 ? this.refs[i] : undefined;
        if (!o) this.fail(`reference ${i} is out of range or not yet complete`);
        return o;
      }
      case 'c':
        return done({ t: 'code', code: this.code() });
      default:
        return this.fail(`unknown marshal type 0x${code.toString(16)}`);
    }
  }

  /** TYPE_LONG: a signed count of 15-bit digits, least significant first. */
  private long(): number | bigint {
    const n = this.i32();
    const size = this.length(Math.abs(n), 2);
    let v = 0n;
    for (let i = 0; i < size; i++) {
      this.need(2);
      const digit = this.view.getUint16(this.pos, true);
      this.pos += 2;
      if (digit > 0x7fff) this.fail('bad digit in a long integer');
      v |= BigInt(digit) << BigInt(15 * i);
    }
    if (n < 0) v = -v;
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  }

  private texts(o: PyObject): string[] {
    const items = pySequence(o);
    if (!items) this.fail(`expected a tuple of names, found ${o.t}`);
    return items.map((x) => pyText(x) ?? '?');
  }

  /** The field layout of a code object depends on the Python version. */
  private code(): PyCode {
    const { major, minor } = this.v;
    const atLeast = (m: number, n: number): boolean => major > m || (major === m && minor >= n);
    if (!atLeast(2, 3)) this.fail(`code objects of Python ${major}.${minor} cannot be read`);
    const argcount = this.i32();
    const posonlyargcount = atLeast(3, 8) ? this.i32() : 0;
    const kwonlyargcount = major >= 3 ? this.i32() : 0;
    if (!atLeast(3, 11)) this.i32(); // co_nlocals
    this.i32(); // co_stacksize
    const flags = this.i32();
    const codeObj = this.object();
    const bytecode = codeObj.t === 'bytes' ? codeObj.v : new Uint8Array(0);
    const constsObj = this.object();
    const consts = pySequence(constsObj) ?? this.fail(`expected a tuple of constants, found ${constsObj.t}`);
    const names = this.texts(this.object());
    const varnames = this.texts(this.object());
    if (atLeast(3, 11)) {
      this.object(); // co_localspluskinds
    } else {
      this.object(); // co_freevars
      this.object(); // co_cellvars
    }
    const filename = pyText(this.object()) ?? '';
    const name = pyText(this.object()) ?? '';
    const qualname = atLeast(3, 11) ? pyText(this.object()) : undefined;
    const firstlineno = this.i32();
    this.object(); // co_lnotab / co_linetable
    if (atLeast(3, 11)) this.object(); // co_exceptiontable
    return { argcount, posonlyargcount, kwonlyargcount, flags, bytecode, consts, names, varnames, filename, name, qualname, firstlineno };
  }
}

/**
 * The items of a marshalled list or tuple, each as a marshal stream of its own.
 *
 * Python marshals a list of code objects (py2exe's scripts) as one stream in which
 * later items refer back to objects of earlier ones (shared names, constants). An
 * item cut out of the stream would point at nothing, so every back reference is
 * replaced by a copy of what it refers to, and the reference flags are cleared.
 * Python 2 interned strings become plain strings for the same reason.
 */
export function splitSequence(bytes: Uint8Array, version: PyVersion, maxOutput = 256 * 1024 * 1024): Uint8Array[] {
  return new MarshalSplitter(bytes, version, maxOutput).split();
}

class MarshalSplitter {
  /** File position of each reference slot's object (its type byte). */
  private readonly refs: number[] = [];
  private readonly interned: number[] = [];
  private out: number[] | undefined;
  private written = 0;
  private depth = 0;
  private readonly view: DataView;
  private readonly lead: number;
  private readonly mid: number;
  private readonly tail: number;

  constructor(
    private readonly b: Uint8Array,
    private readonly v: PyVersion,
    private readonly maxOutput: number,
  ) {
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const atLeast = (m: number, n: number): boolean => v.major > m || (v.major === m && v.minor >= n);
    // Code objects: integers, then 8 objects (3.11: co_localspluskinds and co_qualname replace
    // co_freevars and co_cellvars), then co_firstlineno, then the line table (and exception table).
    this.lead = atLeast(3, 11) ? 5 : atLeast(3, 8) ? 6 : v.major >= 3 ? 5 : 4;
    this.mid = 8;
    this.tail = atLeast(3, 11) ? 2 : 1;
  }

  private fail(message: string, at: number): never {
    throw new MarshalError(`${message} (at byte ${at})`);
  }

  private i32(at: number): number {
    if (at + 4 > this.b.length) this.fail('truncated data', at);
    return this.view.getInt32(at, true);
  }

  private emit(from: number, to: number, typeByte?: number): void {
    if (!this.out) return;
    this.written += to - from;
    if (this.written > this.maxOutput) this.fail('the copied objects are too large', from);
    if (typeByte !== undefined) {
      this.out.push(typeByte);
      from++;
    }
    for (let i = from; i < to; i++) this.out.push(this.b[i] ?? 0);
  }

  /** Walks one object; while `out` is set, writes it with its references inlined. Returns its end. */
  private walk(at: number): number {
    if (++this.depth > 2000) this.fail('nested too deeply', at);
    try {
      return this.walkInner(at);
    } finally {
      this.depth--;
    }
  }

  private walkInner(at: number): number {
    if (at >= this.b.length) this.fail('truncated data', at);
    const code = this.b[at] ?? 0;
    const flag = (code & FLAG_REF) !== 0;
    const t = code & ~FLAG_REF;
    const type = String.fromCharCode(t);
    if (flag && !this.out) this.refs.push(at);
    const simple = (size: number): number => {
      const end = at + size;
      if (end > this.b.length) this.fail('truncated data', at);
      this.emit(at, end, t);
      return end;
    };
    const items = (headerEnd: number, n: number): number => {
      this.emit(at, headerEnd, t);
      let p = headerEnd;
      for (let i = 0; i < n; i++) p = this.walk(p);
      return p;
    };
    switch (type) {
      case '0':
      case 'N':
      case 'F':
      case 'T':
      case 'S':
      case '.':
        return simple(1);
      case 'i':
        return simple(5);
      case 'I':
      case 'g':
        return simple(9);
      case 'y':
        return simple(17);
      case 'l':
        return simple(5 + 2 * Math.abs(this.i32(at + 1)));
      case 'f':
        return simple(2 + (this.b[at + 1] ?? 0));
      case 'x': {
        const first = 1 + (this.b[at + 1] ?? 0);
        return simple(1 + first + 1 + (this.b[at + 1 + first] ?? 0));
      }
      case 't':
        if (this.v.major < 3) {
          if (!this.out) this.interned.push(at);
          // A plain string in the copy: interned-string numbers would not match.
          const end = at + 5 + this.lengthAt(at);
          this.emit(at, end, 0x73);
          return end;
        }
        return simple(5 + this.lengthAt(at));
      case 's':
      case 'u':
      case 'a':
      case 'A':
        return simple(5 + this.lengthAt(at));
      case 'z':
      case 'Z':
        return simple(2 + (this.b[at + 1] ?? 0));
      case 'R': {
        const target = this.interned[this.i32(at + 1)];
        if (target === undefined) this.fail('string reference out of range', at);
        if (this.out) this.walk(target);
        return at + 5;
      }
      case 'r': {
        const target = this.refs[this.i32(at + 1)];
        if (target === undefined || target >= at) this.fail('reference out of range', at);
        if (this.out) this.walk(target);
        return at + 5;
      }
      case '(':
      case '[':
      case '<':
      case '>':
        return items(at + 5, this.lengthAt(at));
      case ')':
        return items(at + 2, this.b[at + 1] ?? 0);
      case '{': {
        this.emit(at, at + 1, t);
        let p = at + 1;
        while (p < this.b.length && this.b[p] !== 0x30) p = this.walk(this.walk(p));
        if (p >= this.b.length) this.fail('truncated dict', at);
        this.emit(p, p + 1);
        return p + 1;
      }
      case ':':
        return items(at + 1, 3);
      case 'c': {
        let p = at + 1 + 4 * this.lead;
        if (p > this.b.length) this.fail('truncated code object', at);
        this.emit(at, p, t);
        for (let i = 0; i < this.mid; i++) p = this.walk(p);
        if (p + 4 > this.b.length) this.fail('truncated code object', at);
        this.emit(p, p + 4);
        p += 4;
        for (let i = 0; i < this.tail; i++) p = this.walk(p);
        return p;
      }
      default:
        return this.fail(`unknown marshal type 0x${code.toString(16)}`, at);
    }
  }

  private lengthAt(at: number): number {
    const n = this.i32(at + 1);
    if (n < 0 || at + 5 + n > this.b.length) this.fail(`length ${n} is larger than the data`, at);
    return n;
  }

  split(): Uint8Array[] {
    const head = (this.b[0] ?? 0) & ~FLAG_REF;
    if (head !== 0x5b && head !== 0x28 && head !== 0x29) throw new MarshalError('expected a list or tuple');
    // Pass 1: number the references in stream order.
    this.walk(0);
    // Pass 2: copy each item on its own.
    const n = head === 0x29 ? (this.b[1] ?? 0) : this.i32(1);
    let p = head === 0x29 ? 2 : 5;
    const result: Uint8Array[] = [];
    for (let i = 0; i < n; i++) {
      this.out = [];
      const end = this.walk(p);
      result.push(Uint8Array.from(this.out));
      this.out = undefined;
      p = end;
    }
    return result;
  }
}

/** Code objects nested in a code object's constants (functions, classes, comprehensions), depth first. */
export function* nestedCode(code: PyCode, maxDepth = 64): Generator<{ code: PyCode; path: readonly string[] }> {
  const walk = function* (c: PyCode, path: readonly string[], depth: number): Generator<{ code: PyCode; path: readonly string[] }> {
    if (depth > maxDepth) return;
    for (const k of c.consts) {
      if (k.t === 'code') {
        const p = [...path, k.code.name];
        yield { code: k.code, path: p };
        yield* walk(k.code, p, depth + 1);
      }
    }
  };
  yield* walk(code, [], 0);
}
