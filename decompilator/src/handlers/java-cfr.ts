import { JavaToolHandlerBase } from './_java-tool-base.js';

/**
 * CFR — Java decompiler by Lee Benfield. Author resumed development March 2026.
 *
 * Repo: https://github.com/leibnitz27/cfr  (MIT-style)
 * Invocation: `java -jar cfr.jar <file.class|file.jar> --outputdir <dir>`
 */
export class JavaCfrHandler extends JavaToolHandlerBase {
  readonly id = 'java-cfr';
  readonly displayName = 'CFR (Java decompiler)';
  readonly formats = ['java-class', 'java-jar'];
  readonly priority = 80;

  protected toolchainId(): string {
    return 'cfr';
  }

  protected buildArgs(_jar: string, input: string, outDir: string): string[] {
    return [input, '--outputdir', outDir];
  }
}
