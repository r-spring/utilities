import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { NativeTraits } from '../detect/native.js';
import type { RelatedFile } from '../types.js';
import { formatBytes } from '../util/bytes.js';

/**
 * Many Windows applications are a small program that only starts a large DLL next to
 * it: decompiling the program shows its startup code and little else. This finds that
 * DLL, so the user can be sent to it.
 */

/** With more functions than this, a program has code of its own worth reading (the C runtime's startup is about 90). */
export const LAUNCHER_MAX_FUNCTIONS = 200;
/** How many times larger than the program the DLL has to be. */
const MIN_RATIO = 10;
const MIN_DLL_BYTES = 1024 * 1024;
/** Runtimes that ship beside a program and are never the program itself. */
const RUNTIME_DLL = /^(api-ms-|ext-ms-|vcruntime|msvc[pr]|ucrtbase|concrt|vcomp|vccorlib|mfc\d|qt\d|libstdc|libgcc|libwinpthread)/i;
/** A plain file name: an import never leads out of the program's folder. */
const DLL_NAME = /^[^\\/:*?"<>|\u0000-\u001f]{1,200}\.dll$/i;

export async function findProgramBehind(
  programPath: string,
  functionCount: number,
  traits: Pick<NativeTraits, 'importedDlls' | 'isDll'> | undefined,
): Promise<RelatedFile | undefined> {
  if (!traits?.importedDlls || traits.isDll || functionCount > LAUNCHER_MAX_FUNCTIONS) return undefined;
  const own = (await fs.stat(programPath)).size;
  let best: { name: string; path: string; size: number } | undefined;
  for (const name of traits.importedDlls) {
    if (!DLL_NAME.test(name) || RUNTIME_DLL.test(name)) continue;
    const file = path.join(path.dirname(programPath), name);
    const st = await fs.stat(file).catch(() => undefined);
    if (st?.isFile() && st.size > (best?.size ?? 0)) best = { name, path: file, size: st.size };
  }
  if (!best || best.size < MIN_DLL_BYTES || best.size < own * MIN_RATIO) return undefined;
  return {
    ...best,
    reason: `${path.basename(programPath)} is a small launcher (${functionCount} functions, mostly startup code). The program itself is probably in ${best.name} (${formatBytes(best.size)}), next to it.`,
  };
}