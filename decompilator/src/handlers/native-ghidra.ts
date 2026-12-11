import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';
import { getLogger } from '../util/logger.js';

/**
 * Ghidra headless handler.
 *
 * Resolution: settings.decompilator.ghidra.path → which(ghidraRun) → fail.
 * (No on-demand download in MVP — Ghidra is ~400 MB plus a JRE; the user
 * is expected to install it manually. Phase B+ will add an optional mirrored
 * download with sha256 pin.)
 *
 * Invocation mirrors the original tintinweb extension but switches to a
 * **PyGhidra**-friendly post-script as of Ghidra 11.3 (in-tree CPython bridge).
 * For now we stay with the Jython post-script for compatibility with 10.x/11.x.
 *
 * Output: one `.c` file per binary, written to memfs as
 *   decompilator:/<basename>-<stamp>/<basename>.c
 */
export class NativeGhidraHandler implements Handler {
  readonly id = 'native-ghidra';
  readonly displayName = 'Ghidra (NSA, headless)';
  readonly formats = ['pe', 'elf', 'macho', 'macho-universal', 'mz'];
  readonly priority = 80;

  async available(): Promise<boolean> {
    const tool = await this.locate();
    return tool !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const tool = await this.locate();
    if (!tool) {
      return {
        kind: 'failed',
        message:
          'Ghidra not found. Install from https://ghidra-sre.org and set `decompilator.ghidra.path` to <ghidra>/support/analyzeHeadless (or analyzeHeadless.bat on Windows).',
      };
    }
    const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-ghidra-'));
    const outFile = path.join(projectDir, 'decompiled.c');
    const scriptDir = path.join(__dirname, '..', 'scripts'); // bundled at packaging time

    ctx.progress.report({ message: 'Ghidra: importing binary…', increment: 5 });
    try {
      const result = await run(tool, {
        args: [
          projectDir,
          'decompilator',
          '-import',
          ctx.uri.fsPath,
          '-scriptPath',
          scriptDir,
          '-postScript',
          'ghidra_decompile.py',
          outFile,
          '-deleteProject',
        ],
        token: ctx.token,
        onStderr: (chunk) => {
          // Custom protocol from ghidra_decompile.py — #DECOMPILE-PROGRESS,<idx>,<total>,<funcname>
          for (const line of chunk.split('\n')) {
            const m = /^#DECOMPILE-PROGRESS,(\d+),(\d+),(.*)$/.exec(line.trim());
            if (m && m[1] && m[2]) {
              const idx = Number(m[1]);
              const total = Number(m[2]);
              const name = m[3] ?? '';
              ctx.progress.report({
                message: `Ghidra: ${name} (${idx}/${total})`,
                increment: total > 0 ? 100 / total : 0,
              });
            } else if (line.trim()) {
              logger.trace(line);
            }
          }
        },
      });
      if (result.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (result.code !== 0) {
        return {
          kind: 'failed',
          message: `Ghidra exited with code ${result.code}`,
          diagnostics: { stderr: result.stderr.slice(-2000) },
        };
      }
      const decompiled = await fs.readFile(outFile, 'utf8');
      const banner =
        `/* Generator: decompilator@${vscode.extensions.getExtension('r-spring.decompilator')?.packageJSON.version ?? 'dev'}` +
        ` (https://github.com/r-spring/decompilator)\n` +
        ` * Target:    ${ctx.uri.fsPath}\n` +
        ` * Backend:   Ghidra\n */\n\n`;
      const fullText = banner + decompiled.replace(/\r\n/g, '\n');
      const outUri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, `${path.basename(ctx.uri.fsPath)}.c`),
      });
      ctx.output.createDirectory(ctx.anchor);
      ctx.output.writeFile(outUri, Buffer.from(fullText, 'utf8'), { create: true, overwrite: true });
      return { kind: 'single', primaryUri: outUri, language: 'cpp' };
    } finally {
      try {
        await fs.rm(projectDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  private async locate(): Promise<string | undefined> {
    const setting = vscode.workspace
      .getConfiguration('decompilator')
      .get<string>('ghidra.path', '');
    if (setting) return setting;
    const found = await which('ghidraRun');
    if (!found) return undefined;
    // analyzeHeadless lives next to ghidraRun under <ghidra>/support/.
    return path.join(path.dirname(found), 'support', process.platform === 'win32' ? 'analyzeHeadless.bat' : 'analyzeHeadless');
  }
}
