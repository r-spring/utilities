import type { DetailValue } from '../types.js';
import type { ByteSource } from './source.js';
import type { PeInfo } from './pe.js';
import type { BytecodeProbeContext } from './bytecode.js';
import { allHeapStrings, parseMetadata, userStrings, type DotnetMetadata } from '../bytecode/dotnetMetadata.js';

/**
 * Obfuscated .NET assemblies: the obfuscator named from the marks it leaves (attribute
 * types, watermarks, naming schemes), and renamed symbols counted. The marks are the
 * ones de4dot and Detect It Easy look for; a mark can be removed, so "names look
 * renamed" also counts on its own.
 */

export interface ObfuscationReport {
  obfuscated: boolean;
  /** "ConfuserEx", "Dotfuscator", ".NET Reactor", "SmartAssembly", "Babel Obfuscator", "Eazfuscator.NET". */
  obfuscator?: string | undefined;
  version?: string | undefined;
  /** What gave it away, in plain words. */
  evidence: string[];
  /** Type, method and field names that look machine-made, of those counted. */
  renamed: number;
  names: number;
  /** Other tricks: anti-disassembly attributes, tampered metadata. */
  traits: string[];
}

/** Metadata larger than this is not read during detection. */
const METADATA_LIMIT = 32 * 1024 * 1024;

/** An identifier a person would write: a letter or "_", then letters, digits and a few signs. */
const READABLE = /^[\p{L}_][\p{L}\p{N}_`$@-]*$/u;

/** A name an obfuscator made: very short, unprintable or invisible characters, or Eazfuscator's "#=" scheme. */
export function looksRenamed(name: string): boolean {
  if (name.length <= 2) return true;
  if (name.startsWith('#=')) return true;
  return !READABLE.test(name);
}

const latin = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');

export function analyzeObfuscation(md: DotnetMetadata): ObfuscationReport {
  const strings = new Set(allHeapStrings(md.strings));
  const has = (s: string): boolean => strings.has(s);
  const count = (re: RegExp): number => [...strings].filter((s) => re.test(s)).length;
  const blobText = latin(md.blob);
  const evidence: string[] = [];
  // The first obfuscator named wins; later marks only add evidence.
  const hit: { name?: string; version?: string } = {};
  const found = (name: string, why: string, v?: string): void => {
    hit.name ??= name;
    if (hit.name === name && v) hit.version ??= v;
    evidence.push(why);
  };

  // ConfuserEx (and the older Confuser): the ConfusedByAttribute watermark.
  const exVersion = /ConfuserEx v(\d+(?:\.\d+)+)/.exec(blobText)?.[1] ?? /Confuser\.Core (\d+(?:\.\d+)+)/.exec(blobText)?.[1];
  const classicVersion = /Confuser v(\d+(?:\.\d+)+)/.exec(blobText)?.[1];
  if (has('ConfusedByAttribute')) {
    if (classicVersion && !exVersion) found('Confuser', 'a ConfusedByAttribute type', classicVersion);
    else found('ConfuserEx', 'a ConfusedByAttribute type', exVersion);
  } else if (exVersion) {
    found('ConfuserEx', 'a "ConfuserEx v…" watermark', exVersion);
  }
  if (has('DotfuscatorAttribute')) found('Dotfuscator', 'a DotfuscatorAttribute type');
  if (md.typeDefs.some((t) => t.namespace === 'SmartAssembly.Attributes' || t.namespace.startsWith('SmartAssembly.'))) {
    found('SmartAssembly', 'types in the SmartAssembly namespace');
  }
  // Babel: one attribute or the other; both together is a fake (Detect It Easy's rule).
  const babelOld = has('BabelObfuscatorAttribute');
  const babelNew = has('BabelAttribute');
  if (babelOld !== babelNew) found('Babel Obfuscator', babelOld ? 'a BabelObfuscatorAttribute type' : 'a BabelAttribute type', babelOld ? '1.x or 2.x' : '3.x');
  if (count(/^#=[a-zA-Z][A-Za-z0-9+/_$]{3,}=*$/) >= 3) found('Eazfuscator.NET', 'names in Eazfuscator\'s "#=…" scheme');
  if (count(/^m_[0-9a-f]{32}$/i) >= 5) found('.NET Reactor', 'members named "m_" and 32 hex digits', '6.x');
  if (count(/^\$\$method0x[0-9a-f]{7}-\d+$/i) >= 2) found('.NET Reactor', '"$$method0x…" names', '6.5 or later');
  const us = md.userStrings.length > 0 && md.userStrings.length <= 4 * 1024 * 1024 ? userStrings(md.userStrings) : [];
  if (us.some((s) => s.includes('Eziriz\'s ".NET Reactor"'))) found('.NET Reactor', 'the .NET Reactor demo notice');

  const traits: string[] = [];
  if (md.typeRefs.some((t) => t.name === 'SuppressIldasmAttribute')) traits.push('SuppressIldasm (asks disassemblers to refuse; ILSpy ignores it)');
  if (md.problems.length > 0) traits.push(`tampered metadata: ${md.problems.join('; ')}`);

  const names = [
    ...md.typeDefs.map((t) => t.name).filter((n) => n !== '<Module>' && !n.startsWith('<')),
    ...md.methods.filter((n) => !n.startsWith('.') && !n.startsWith('<') && !n.includes('.')),
    ...md.fields.filter((n) => !n.startsWith('<') && n !== 'value__'),
  ];
  const renamed = names.filter(looksRenamed).length;
  const mostlyRenamed = names.length >= 8 && renamed / names.length >= 0.5;
  if (mostlyRenamed) evidence.push(`${renamed} of ${names.length} type, method and field names look machine-made`);

  return { obfuscated: hit.name !== undefined || mostlyRenamed, obfuscator: hit.name, version: hit.version, evidence, renamed, names: names.length, traits };
}

/** The headline, e.g. "ConfuserEx 1.6.0" or "an unknown obfuscator". */
export function obfuscatorName(r: ObfuscationReport): string {
  return r.obfuscator ? `${r.obfuscator}${r.version ? ` ${r.version}` : ''}` : 'an unknown obfuscator';
}

/** Called from probePe for an assembly with metadata: adds "dotnet-obfuscated" when it is. */
export async function probeDotnetObfuscation(src: ByteSource, pe: PeInfo, out: BytecodeProbeContext['out']): Promise<void> {
  const clr = pe.clr;
  if (!clr || clr.metadataOffset === undefined || clr.metadataSize === undefined) return;
  if (clr.metadataSize < 32 || clr.metadataSize > METADATA_LIMIT) return;
  const size = Math.min(clr.metadataSize, src.size - clr.metadataOffset);
  if (size < 32) return;
  let md: DotnetMetadata;
  try {
    md = parseMetadata(await src.read(clr.metadataOffset, size));
  } catch {
    return;
  }
  const r = analyzeObfuscation(md);
  if (!r.obfuscated) return;
  const name = obfuscatorName(r);
  const details: Record<string, DetailValue> = {
    obfuscator: r.obfuscator ?? 'unknown',
    renamedNames: `${r.renamed} of ${r.names}`,
    evidence: r.evidence,
  };
  if (r.version) details['obfuscatorVersion'] = r.version;
  if (r.traits.length > 0) details['traits'] = r.traits;
  out.add('dotnet-obfuscated', `Obfuscated .NET assembly (${name})`, 0.985, r.evidence[0] ?? 'obfuscation marks', details);
  out.warn(
    `Obfuscated with ${name}: renamed symbols do not come back, and code the obfuscator encrypted or mangled may not decompile cleanly. ` +
      'On Windows, de4dot cleans the assembly before ILSpy; elsewhere ILSpy shows it as it is.',
  );
}
