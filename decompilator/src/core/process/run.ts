import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { type Logger, nullLogger } from '../types.js';
import { batchInvocation, isBatchFile, UnsafeArgumentError } from './cmd.js';
import { killTree } from './killTree.js';

export interface RunOptions {
  args?: readonly string[] | undefined;
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** Required: every external process gets a time limit. */
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  onStdout?: ((text: string) => void) | undefined;
  onStderr?: ((text: string) => void) | undefined;
  /** Characters of stdout/stderr kept in memory per stream (the tail is kept). Default 256 KiB. */
  maxCapture?: number | undefined;
  logger?: Logger | undefined;
}

export interface RunError {
  /** ENOENT, EINVAL, EACCES, UNSAFE_ARGUMENT, ... */
  code: string;
  message: string;
}

export interface RunResult {
  /** True when the process started, exited with code 0, and was neither cancelled nor timed out. */
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  /** Set when the process could not be started at all. */
  error?: RunError | undefined;
  durationMs: number;
}

class Tail {
  private parts: string[] = [];
  private length = 0;
  truncated = false;
  constructor(private readonly max: number) {}
  push(text: string): void {
    this.parts.push(text);
    this.length += text.length;
    if (this.length > this.max * 2) this.compact();
  }
  private compact(): void {
    let s = this.parts.join('');
    if (s.length > this.max) {
      s = s.slice(s.length - this.max);
      this.truncated = true;
    }
    this.parts = [s];
    this.length = s.length;
  }
  value(): string {
    this.compact();
    return this.parts.join('');
  }
}

function errorResult(code: string, message: string, t0: number): RunResult {
  return {
    ok: false,
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    cancelled: false,
    error: { code, message },
    durationMs: Date.now() - t0,
  };
}

/**
 * Start a program without a shell, with arguments as an array, a time limit, and
 * cancellation. Cancel and timeout kill the whole process tree. Batch files on
 * Windows go through cmd.exe with strict quoting (see cmd.ts).
 */
export async function runProcess(command: string, opts: RunOptions): Promise<RunResult> {
  const t0 = Date.now();
  const logger = opts.logger ?? nullLogger;
  const isWin = process.platform === 'win32';
  let file = command;
  let args = [...(opts.args ?? [])];
  let verbatim = false;
  if (isWin && isBatchFile(command)) {
    try {
      ({ file, args } = batchInvocation(command, args, opts.env ?? process.env));
      verbatim = true;
    } catch (err) {
      if (err instanceof UnsafeArgumentError) return errorResult('UNSAFE_ARGUMENT', err.message, t0);
      throw err;
    }
  }
  if (opts.signal?.aborted) {
    return { ...errorResult('CANCELLED', 'cancelled before start', t0), error: undefined, cancelled: true };
  }

  logger.debug(`run: ${[command, ...(opts.args ?? [])].map(quoteForLog).join(' ')}`);
  let child: ChildProcess;
  try {
    child = spawn(file, args, {
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
      detached: !isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.env !== undefined ? { env: opts.env } : {}),
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return errorResult(e.code ?? 'SPAWN_FAILED', `Could not start ${command}: ${e.message}`, t0);
  }

  const max = opts.maxCapture ?? 256 * 1024;
  const out = new Tail(max);
  const errTail = new Tail(max);
  const outDecoder = new StringDecoder('utf8');
  const errDecoder = new StringDecoder('utf8');
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = outDecoder.write(chunk);
    if (!text) return;
    out.push(text);
    opts.onStdout?.(text);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = errDecoder.write(chunk);
    if (!text) return;
    errTail.push(text);
    opts.onStderr?.(text);
  });

  return new Promise<RunResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let killing: Promise<void> | undefined;
    let spawnError: RunError | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    const kill = (): void => {
      killing ??= killTree(child).catch(() => undefined);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      logger.warn(`process timed out after ${Math.round(opts.timeoutMs / 1000)} s: ${command}`);
      kill();
    }, Math.max(1, opts.timeoutMs));
    const onAbort = (): void => {
      cancelled = true;
      logger.info(`cancelled; stopping ${command} (pid ${child.pid ?? '?'}) and its child processes`);
      kill();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (closeTimer) clearTimeout(closeTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      const tailOut = outDecoder.end();
      if (tailOut) out.push(tailOut);
      const tailErr = errDecoder.end();
      if (tailErr) errTail.push(tailErr);
      const result: RunResult = {
        ok: !spawnError && !timedOut && !cancelled && exit?.code === 0,
        exitCode: exit?.code ?? null,
        signal: exit?.signal ?? null,
        stdout: out.value(),
        stderr: errTail.value(),
        stdoutTruncated: out.truncated,
        stderrTruncated: errTail.truncated,
        timedOut,
        cancelled,
        error: spawnError,
        durationMs: Date.now() - t0,
      };
      // Make sure the tree is really gone before reporting a cancel or timeout.
      void (killing ?? Promise.resolve()).then(() => resolve(result));
    };

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (child.pid === undefined) {
        spawnError = { code: err.code ?? 'SPAWN_FAILED', message: `Could not start ${command}: ${err.message}` };
        finish();
      } else {
        logger.warn(`process error (${command}): ${err.message}`);
      }
    });
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      // Wait briefly for the pipes to drain; a grandchild may hold them open.
      closeTimer = setTimeout(finish, 2000);
    });
    child.on('close', (code, signal) => {
      exit ??= { code, signal };
      finish();
    });
  });
}

/** A one-line explanation of why a run failed, for messages. */
export function describeRunFailure(r: RunResult, toolName: string, timeoutMs?: number): string {
  if (r.error) {
    if (r.error.code === 'ENOENT') return `${toolName} could not be started: the program was not found (${r.error.message}).`;
    if (r.error.code === 'UNSAFE_ARGUMENT') return r.error.message;
    return `${toolName} could not be started (${r.error.code}): ${r.error.message}`;
  }
  if (r.cancelled) return 'Cancelled.';
  if (r.timedOut) {
    const limit = timeoutMs !== undefined ? ` after ${Math.round(timeoutMs / 60000)} minute(s)` : '';
    return `${toolName} was stopped because it ran too long${limit}. Raise "decompilator.processTimeoutMinutes" for very large files.`;
  }
  const lastLines = lastMeaningfulLines(r.stderr || r.stdout, 6);
  const how = r.exitCode !== null ? `exited with code ${r.exitCode}` : `was killed by ${r.signal ?? 'a signal'}`;
  return lastLines ? `${toolName} ${how}:\n${lastLines}` : `${toolName} ${how} without an error message.`;
}

export function lastMeaningfulLines(text: string, count: number): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
    .slice(-count)
    .join('\n');
}

function quoteForLog(arg: string): string {
  return arg === '' || /[\s"']/.test(arg) ? JSON.stringify(arg) : arg;
}
