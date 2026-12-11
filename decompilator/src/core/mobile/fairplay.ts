import type { ByteSource } from '../detect/source.js';
import { machoCpuName, machoMagic, parseFat } from '../detect/macho.js';
import { u32be } from '../util/bytes.js';

/**
 * App Store encryption (FairPlay) of a Mach-O file, slice by slice. An encrypted slice has
 * an LC_ENCRYPTION_INFO(_64) command with cryptid != 0: its code pages are ciphertext
 * that only an iPhone or iPad holding the purchase can decrypt.
 */

export interface SliceEncryption {
  cpu: string;
  /** Offset of the slice in the file (0 for a thin binary). */
  offset: number;
  /** The slice carries an encryption command at all (App Store builds do, even decrypted ones). */
  hasEncryptionInfo: boolean;
  encrypted: boolean;
  cryptoff?: number | undefined;
  cryptsize?: number | undefined;
}

const LC_ENCRYPTION_INFO = 0x21;
const LC_ENCRYPTION_INFO_64 = 0x2c;

async function slice(src: ByteSource, offset: number): Promise<SliceEncryption | undefined> {
  const head = await src.read(offset, 32);
  const magic = machoMagic(head);
  if (!magic || head.length < 28) return undefined;
  const { bits, r } = magic;
  const cpu = machoCpuName(r.u32(head, 4));
  const ncmds = Math.min(r.u32(head, 16), 4096);
  const sizeofcmds = Math.min(r.u32(head, 20), 4 * 1024 * 1024);
  const cmds = await src.read(offset + (bits === 64 ? 32 : 28), sizeofcmds);
  const out: SliceEncryption = { cpu, offset, hasEncryptionInfo: false, encrypted: false };
  let off = 0;
  for (let i = 0; i < ncmds && off + 8 <= cmds.length; i++) {
    const cmd = r.u32(cmds, off);
    const size = r.u32(cmds, off + 4);
    if (size < 8 || off + size > cmds.length) break;
    if ((cmd === LC_ENCRYPTION_INFO || cmd === LC_ENCRYPTION_INFO_64) && size >= 20) {
      out.hasEncryptionInfo = true;
      out.cryptoff = r.u32(cmds, off + 8);
      out.cryptsize = r.u32(cmds, off + 12);
      if (r.u32(cmds, off + 16) !== 0) out.encrypted = true;
    }
    off += size;
  }
  return out;
}

/** Undefined when the file is not Mach-O; one entry per slice otherwise. */
export async function machoEncryption(src: ByteSource): Promise<SliceEncryption[] | undefined> {
  const head = await src.read(0, 4096);
  const magic = u32be(head, 0);
  if (magic === 0xcafebabe || magic === 0xcafebabf) {
    const n = u32be(head, 4);
    if (n === 0 || n > 40) return undefined;
    const archs = parseFat(head, src.size);
    if (!archs) return undefined;
    const out: SliceEncryption[] = [];
    for (const a of archs) {
      const s = await slice(src, a.offset);
      if (s) out.push(s);
    }
    return out.length > 0 ? out : undefined;
  }
  const s = await slice(src, 0);
  return s ? [s] : undefined;
}

/** One plain sentence for a report. */
export function describeEncryption(slices: readonly SliceEncryption[]): string {
  const enc = slices.filter((s) => s.encrypted);
  if (enc.length === 0) {
    return slices.some((s) => s.hasEncryptionInfo)
      ? 'Not encrypted (the App Store encryption command is present but its cryptid is 0, so it has been decrypted).'
      : 'Not encrypted.';
  }
  const which = enc.map((s) => s.cpu).join(', ');
  return enc.length === slices.length
    ? `Encrypted with App Store FairPlay (${which}). The code can only be decrypted on an iPhone or iPad that has the app installed; decompiling it here would only show ciphertext.`
    : `Partly encrypted: the ${which} slice(s) use App Store FairPlay; ${slices.filter((s) => !s.encrypted).map((s) => s.cpu).join(', ')} is readable.`;
}
