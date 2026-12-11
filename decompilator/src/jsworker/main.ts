import * as fs from 'node:fs/promises';
import { PROGRESS_PREFIX, type JsWorkerJob, type JsWorkerResult } from '../core/js/workerProtocol.js';
import { processJob } from './process.js';

/**
 * The JavaScript worker: `dist/jsworker.js`, one self-contained file in the .vsix.
 *
 * The extension starts it as its own process with VS Code's runtime
 * (`ELECTRON_RUN_AS_NODE=1`), so a huge or hostile file can only exhaust this
 * process, which a time limit and cancel stop with its whole tree. Usage:
 *
 *   jsworker <job.json>
 *
 * It reads the JsWorkerJob, writes its files into job.outDir, and its JsWorkerResult
 * to job.resultPath. Progress lines go to stdout.
 */

async function main(): Promise<number> {
  const jobPath = process.argv[2];
  if (!jobPath) {
    process.stderr.write('usage: jsworker <job.json>\n');
    return 2;
  }
  const job = JSON.parse(await fs.readFile(jobPath, 'utf8')) as JsWorkerJob;
  let last = -1;
  const result: JsWorkerResult = await processJob(job, (percent, message) => {
    if (percent === last) return;
    last = percent;
    process.stdout.write(`${PROGRESS_PREFIX}${percent} ${message}\n`);
  }).catch((err: unknown) => ({
    ok: false,
    error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    deobfuscated: false,
    sandboxCalls: 0,
    evalUnwrapped: 0,
    steps: [],
    warnings: [],
  }));
  await fs.writeFile(job.resultPath, JSON.stringify(result), 'utf8');
  return result.ok ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  },
);
