import { JavaToolHandlerBase } from './_java-tool-base.js';

/**
 * JADX — Android decompiler (also handles .jar/.class).
 *
 * Repo: https://github.com/skylot/jadx  (Apache-2.0)
 * Invocation: `java -jar jadx.jar -d <outDir> [-j <threads>] <file.apk|aab|dex|jar|class>`
 */
export class AndroidJadxHandler extends JavaToolHandlerBase {
  readonly id = 'android-jadx';
  readonly displayName = 'JADX (Android/Java decompiler)';
  readonly formats = ['android-apk', 'android-aab', 'dex', 'java-jar', 'java-class'];
  readonly priority = 100;

  protected toolchainId(): string {
    return 'jadx';
  }

  protected override primaryFileNames: string[] = ['sources/MainActivity.java', 'sources/Main.java', 'AndroidManifest.xml'];

  protected buildArgs(_jar: string, input: string, outDir: string): string[] {
    const cpus = require('node:os').cpus().length;
    return [
      '-d',
      outDir,
      '-j',
      String(Math.max(2, Math.min(8, cpus))),
      '--no-debug-info',
      input,
    ];
  }

  protected override parseProgress(chunk: string): { percent?: number; message?: string } | undefined {
    const m = /(\d+)\s*%/.exec(chunk);
    if (m) {
      return { message: `decompiling… ${m[1]}%` };
    }
    return undefined;
  }
}
