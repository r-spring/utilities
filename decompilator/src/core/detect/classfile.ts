import { has, u16be, u32be } from '../util/bytes.js';

/**
 * The internal name of the class a `.class` file defines ("com/example/Foo$Bar"),
 * read from its constant pool. Undefined when the file is not a well-formed class.
 */
export function classFileName(b: Uint8Array): string | undefined {
  if (u32be(b, 0) !== 0xcafebabe || !has(b, 0, 10)) return undefined;
  const count = u16be(b, 8);
  const utf8 = new Map<number, string>();
  const classes = new Map<number, number>();
  let o = 10;
  for (let i = 1; i < count; i++) {
    if (!has(b, o, 1)) return undefined;
    const tag = b[o] ?? 0;
    switch (tag) {
      case 1: {
        if (!has(b, o + 1, 2)) return undefined;
        const len = u16be(b, o + 1);
        if (!has(b, o + 3, len)) return undefined;
        utf8.set(i, Buffer.from(b.buffer, b.byteOffset + o + 3, len).toString('utf8'));
        o += 3 + len;
        break;
      }
      case 7:
        classes.set(i, u16be(b, o + 1));
        o += 3;
        break;
      case 8:
      case 16:
      case 19:
      case 20:
        o += 3;
        break;
      case 15:
        o += 4;
        break;
      case 3:
      case 4:
      case 9:
      case 10:
      case 11:
      case 12:
      case 17:
      case 18:
        o += 5;
        break;
      case 5:
      case 6:
        o += 9;
        i++; // longs and doubles take two slots
        break;
      default:
        return undefined;
    }
  }
  if (!has(b, o, 4)) return undefined;
  const thisClass = u16be(b, o + 2);
  const nameIndex = classes.get(thisClass);
  const name = nameIndex !== undefined ? utf8.get(nameIndex) : undefined;
  return name && /^[^\s;[]+$/.test(name) ? name : undefined;
}
