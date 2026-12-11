import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import * as vscode from 'vscode';
import { getLogger } from './logger.js';

export interface RunOptions {
  /** Arguments. Never pass `shell: true`; arguments are passed as an array to avoid shell-injection. */
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional stdin payload (Buffer or string). */
  stdin?: Buffer | string;
  /** Streams stdout chunks as they arrive. */
  onStdout?: (chunk: string) => void;
  /** Streams stderr chunks as they arrive. */
  onStderr?: (chunk: string) => void;
  /** Cancellation token; SIGKILL on cancel. */
  token?: vscode.CancellationToken;
  /** Kill the process if it exceeds this many milliseconds. */
  timeoutMs?: number;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  cancelled: boolean;
}

/**
 * Safe, cancellable child_process wrapper.
 *
 * Hard rules:
 *  - never uses shell: true (no shell-injection surface)
 *  - arguments are always an array
 *  - SIGKILL on cancel or timeout
 *  - logs the command + arguments at debug level
 */
export async function run(command: string, options: RunOptions): Promise<RunResult> {
  const logger = getLogger();
  const t0 = Date.now();
  let cancelled = false;

  const spawnOpts: SpawnOptions = {
    shell: false,
    stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  };

  logger.debug(`spawn ${command} ${options.args.map(quoteForLog).join(' ')}`);
  const child: ChildProcess = spawn(command, [...options.args], spawnOpts);

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutChunks.push(chunk);
    options.onStdout?.(chunk);
  });
  child.stderr?.on('data', (chunk: string) => {
    stderrChunks.push(chunk);
    options.onStderr?.(chunk);
  });

  if (options.stdin !== undefined && child.stdin) {
    child.stdin.end(options.stdin);
  }

  let timeoutHandle: NodeJS.Timeout | undefined;
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      logger.warn(`process timed out after ${options.timeoutMs}ms: ${command}`);
      child.kill('SIGKILL');
    }, options.timeoutMs);
  }

  const cancelSub = options.token?.onCancellationRequested(() => {
    cancelled = true;
    logger.info(`cancellation requested; killing pid=${child.pid}`);
    child.kill('SIGKILL');
  });

  return new Promise<RunResult>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      cancelSub?.dispose();
      resolve({
        code,
        signal,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
        durationMs: Date.now() - t0,
        cancelled,
      });
    };
    child.on('exit', (code, signal) => finish(code, signal));
    child.on('error', (err) => {
      logger.error(`spawn error for ${command}: ${err.message}`);
      finish(null, null);
    });
  });
}

function quoteForLog(arg: string): string {
  if (arg === '' || /[\s"']/.test(arg)) {
    return JSON.stringify(arg);
  }
  return arg;
}
