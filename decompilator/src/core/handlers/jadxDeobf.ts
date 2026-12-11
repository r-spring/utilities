import type { HandlerContext, HandlerOutcome } from '../types.js';
import { JadxHandler, type StagedInput } from './java.js';

/** What JADX reads. */
const JADX_FORMATS = ['android-apk', 'android-aab', 'dex', 'java-jar', 'java-class'];

/**
 * "Decompile with renaming": JADX with `--deobf`, for code an obfuscator (ProGuard, R8,
 * Allatori...) left with names like a, b and c. JADX gives every short, duplicate or
 * invalid name a unique one and notes the old name in a comment, so the code can be read
 * and searched. The original names are not in the file and do not come back.
 *
 * Only on request: it takes no format, so Decompile never tries it on its own (JADX
 * already ran, and a second full run would only repeat a failure); "Decompile With…"
 * lists it with the other handlers, and it then reads the format detection found.
 */
export class JadxDeobfHandler extends JadxHandler {
  override readonly id: string = 'android-jadx-deobf';
  override readonly displayName: string = 'JADX with renaming (for obfuscated Java and Android code)';
  override readonly formats: string[] = [];
  override readonly priority: number = 0;
  override readonly formatPriority: Readonly<Record<string, number>> = {};

  protected override toolArgs(staged: StagedInput, outDir: string): string[] {
    return [...super.toolArgs(staged, outDir), '--deobf'];
  }

  override async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const format = ctx.report.matches.find((m) => JADX_FORMATS.includes(m.id));
    if (!format) return { ok: false, message: 'JADX reads APK, AAB, DEX, JAR and class files; this file was not detected as one of them.' };
    const outcome = await super.run({ ...ctx, format });
    if (!outcome.ok) return outcome;
    const note =
      'Decompiled with renaming (JADX --deobf): short, duplicate and invalid names were replaced with unique ones, ' +
      'and a comment gives the name each had in the file. The original names are not in the file and do not come back.';
    return { ...outcome, warnings: [note, ...(outcome.warnings ?? [])] };
  }
}
