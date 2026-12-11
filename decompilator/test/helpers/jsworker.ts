import * as esbuild from 'esbuild';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The JavaScript worker bundled the way esbuild.config.mjs bundles it, into a temporary
 * folder, so handler tests run the real worker process without `npm run build`.
 */
export async function buildWorker(): Promise<{ worker: string; cleanup: () => Promise<void> }> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-jsworker-')));
  const worker = path.join(dir, 'dist', 'jsworker.js');
  await esbuild.build({
    entryPoints: ['src/jsworker/main.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: worker,
    external: ['isolated-vm', 'supports-color'],
    alias: { '@babel/core': './src/jsworker/stubs/babel-core.ts' },
    logLevel: 'silent',
  });
  return { worker, cleanup: () => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) };
}
