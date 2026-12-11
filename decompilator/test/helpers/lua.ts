/**
 * Hand-built Lua and LuaJIT chunks for the unit tests, laid out byte by byte as
 * ldump.c (5.1, 5.4) and lj_bcwrite.c (LuaJIT 2.1) write them. Each compiles
 * `print("hi")` (plus a few constants), so the expected listing is known exactly.
 */

class Bytes {
  readonly out: number[] = [];
  u8(...v: number[]): this {
    for (const x of v) this.out.push(x & 0xff);
    return this;
  }
  str(s: string): this {
    for (const b of Buffer.from(s, 'utf8')) this.out.push(b);
    return this;
  }
  u32(v: number): this {
    return this.u8(v, v >>> 8, v >>> 16, v >>> 24);
  }
  u64(v: number): this {
    return this.u32(v).u32(Math.floor(v / 2 ** 32));
  }
  f64(v: number): this {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v);
    return this.u8(...b);
  }
  /** Lua 5.4 dumpSize: 7-bit groups, most significant first, the last byte marked with 0x80. */
  varint(v: number): this {
    const groups: number[] = [];
    do {
      groups.unshift(v & 0x7f);
      v = Math.floor(v / 128);
    } while (v > 0);
    groups[groups.length - 1] = (groups[groups.length - 1] as number) | 0x80;
    return this.u8(...groups);
  }
  uleb(v: number): this {
    do {
      let b = v & 0x7f;
      v = Math.floor(v / 128);
      if (v > 0) b |= 0x80;
      this.out.push(b);
    } while (v > 0);
    return this;
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

const LUAC_DATA = [0x19, 0x93, 0x0d, 0x0a, 0x1a, 0x0a];

/** Lua 5.4: GETTABUP/LOADK/CALL/RETURN, constants "print" and "hi", upvalue _ENV. */
export function lua54Chunk(opts: { stripped?: boolean } = {}): Uint8Array {
  const b = new Bytes();
  b.str('\u001bLua').u8(0x54, 0x00, ...LUAC_DATA, 4, 8, 8).u64(0x5678).f64(370.5);
  b.u8(1); // upvalues of the main closure
  // source
  if (opts.stripped) b.varint(0);
  else b.varint('@test.lua'.length + 1).str('@test.lua');
  b.varint(0).varint(0).u8(0, 1, 2); // linedefined, lastlinedefined, numparams, is_vararg, maxstacksize
  const code = [
    81, // VARARGPREP 0
    11, // GETTABUP 0 0 0
    3 | (1 << 7) | (1 << 15), // LOADK 1 1
    68 | (2 << 16) | (1 << 24), // CALL 0 2 1
    70 | (1 << 16) | (1 << 24), // RETURN 0 1 1
  ];
  b.varint(code.length);
  for (const i of code) b.u32(i >>> 0);
  b.varint(3);
  b.u8(0x04).varint(6).str('print');
  b.u8(0x04).varint(3).str('hi');
  b.u8(0x13).f64(2.5); // a float constant
  b.varint(1).u8(1, 0, 0); // upvalue _ENV: in stack, index 0, kind 0
  b.varint(0); // no nested functions
  if (opts.stripped) {
    b.varint(0).varint(0).varint(0).varint(0);
  } else {
    b.varint(code.length).u8(1, 0, 0, 0, 0); // line deltas
    b.varint(0); // abslineinfo
    b.varint(0); // locals
    b.varint(1).varint(5).str('_ENV');
  }
  return b.bytes();
}

/** Lua 5.1: GETGLOBAL/LOADK/CALL/RETURN with 8-byte size_t and a nested function. */
export function lua51Chunk(opts: { stripped?: boolean } = {}): Uint8Array {
  const b = new Bytes();
  b.str('\u001bLua').u8(0x51, 0, 1, 4, 8, 4, 8, 0);
  const str = (s: string | undefined): void => {
    if (s === undefined) b.u64(0);
    else b.u64(Buffer.byteLength(s) + 1).str(s).u8(0);
  };
  const fn = (source: string | undefined, code: number[], constants: string[], nested: (() => void)[], lines: boolean, locals: string[]): void => {
    str(source);
    b.u32(0).u32(0).u8(0, 0, 2, 2); // linedefined, lastlinedefined, nups, numparams, is_vararg, maxstacksize
    b.u32(code.length);
    for (const i of code) b.u32(i >>> 0);
    b.u32(constants.length);
    for (const k of constants) {
      b.u8(4);
      str(k);
    }
    b.u32(nested.length);
    for (const n of nested) n();
    b.u32(lines ? code.length : 0);
    if (lines) for (let i = 0; i < code.length; i++) b.u32(1);
    b.u32(lines ? locals.length : 0);
    if (lines) for (const l of locals) {
      str(l);
      b.u32(0).u32(code.length - 1);
    }
    b.u32(0); // upvalue names
  };
  const child = (): void => fn(undefined, [30 | (1 << 23)], [], [], !opts.stripped, []); // RETURN 0 1
  fn(
    opts.stripped ? undefined : '@test.lua',
    [
      5, // GETGLOBAL 0 0 ; print
      1 | (1 << 6) | (1 << 14), // LOADK 1 1 ; "hi"
      28 | (2 << 23) | (1 << 14), // CALL 0 2 1
      36 | (2 << 6), // CLOSURE 2 0
      30 | (1 << 23), // RETURN 0 1
    ],
    ['print', 'hi'],
    [child],
    !opts.stripped,
    ['f'],
  );
  return b.bytes();
}

/** LuaJIT 2.1: a child function and a main chunk with GGET/KSTR/CALL/FNEW/RET0. */
export function luajitChunk(opts: { stripped?: boolean } = {}): Uint8Array {
  const b = new Bytes();
  b.u8(0x1b, 0x4c, 0x4a, 2);
  b.uleb(opts.stripped ? 0x02 : 0x00);
  if (!opts.stripped) b.uleb('@test.lua'.length).str('@test.lua');

  const proto = (body: Bytes): void => {
    b.uleb(body.out.length);
    b.u8(...body.out);
  };
  // Child: RET0 0 1
  const child = new Bytes();
  child.u8(0, 0, 1, 0).uleb(0).uleb(0).uleb(1);
  if (!opts.stripped) child.uleb(2).uleb(3).uleb(1); // sizedbg, firstline, numline
  child.u32(75 | (1 << 16));
  if (!opts.stripped) child.u8(0, 0); // one line entry, empty varinfo
  proto(child);

  // Main: GGET 0 "print"; KSTR 1 "hi"; CALL 0 1 2; FNEW 0 child; RET0 0 1
  const main = new Bytes();
  main.u8(0x02, 0, 3, 0).uleb(3).uleb(2).uleb(5);
  const dbg = new Bytes();
  dbg.u8(1, 1, 1, 2, 2); // line deltas
  dbg.u8(0x63).str('x').u8(0).uleb(1).uleb(3); // local "cx" from pc 1 to 4
  dbg.u8(0);
  if (!opts.stripped) main.uleb(dbg.out.length).uleb(1).uleb(2);
  main.u32(54 | (2 << 16)); // GGET 0 D=2 -> kgc[~2] = file index 0 = "print"
  main.u32(39 | (1 << 8) | (1 << 16)); // KSTR 1 D=1 -> file index 1 = "hi"
  main.u32(66 | (2 << 16) | (1 << 24)); // CALL 0 B=1 C=2
  main.u32(51 | (0 << 16)); // FNEW 0 D=0 -> file index 2 = child
  main.u32(75 | (1 << 16)); // RET0 0 1
  main.uleb(5 + 5).str('print');
  main.uleb(5 + 2).str('hi');
  main.uleb(0); // child prototype
  main.uleb(42 << 1); // integer 42
  main.u8(0x01).u8(0x80, 0x80, 0xe0, 0xff, 0x03); // number 1.5 (lo 0, hi 0x3FF80000)
  if (!opts.stripped) main.u8(...dbg.out);
  proto(main);
  b.uleb(0);
  return b.bytes();
}
