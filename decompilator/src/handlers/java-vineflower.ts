import { JavaToolHandlerBase } from './_java-tool-base.js';

/**
 * Vineflower — modern Fernflower fork.
 *
 * Repo: https://github.com/Vineflower/vineflower  (Apache-2.0)
 * Invocation: `java -jar vineflower.jar [options] <in.jar|in.class> <outdir>`
 * Notable flags:
 *   --decompile-inner   --remove-bridge        --hide-default-constructor
 *   --threads=<n>       --decompile-generics   --bytecode
 */
export class JavaVineflowerHandler extends JavaToolHandlerBase {
  readonly id = 'java-vineflower';
  readonly displayName = 'Vineflower (Java decompiler)';
  readonly formats = ['java-class', 'java-jar'];
  readonly priority = 90;

  protected toolchainId(): string {
    return 'vineflower';
  }

  protected buildArgs(_jar: string, input: string, outDir: string): string[] {
    // Verified flag name per https://vineflower.org/usage/ (2026-05-17). The
    // documented form is `--thread-count=<n>`, not `--threads=<n>`.
    return [
      `--thread-count=${Math.max(2, Math.min(8, require('node:os').cpus().length))}`,
      '--decompile-generics',
      input,
      outDir,
    ];
  }
}
