import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { HandlerContext } from '../types.js';
import { runProcess, type RunResult } from '../process/run.js';
import type { ResolvedTool } from '../toolchain/toolbox.js';
import { safeAsciiName } from '../archive/safePath.js';
import { lineSplitter } from './common.js';

/** Shared plumbing for the bytecode handlers (Lua, LuaJIT, Flash, EVM, AutoIt, de4dot). */

/** The input's base name, safe as a file name in the output ("script" for "script.luac"). */
export function outputBase(ctx: HandlerContext, fallback: string): string {
  return safeAsciiName(path.basename(ctx.input.name, path.extname(ctx.input.name)), fallback);
}

export async function readInput(ctx: HandlerContext, limit = 256 * 1024 * 1024): Promise<Buffer> {
  if (ctx.input.size > limit) throw new Error(`The file is ${ctx.input.size} bytes; files above ${limit} bytes are not read into memory.`);
  return fs.readFile(ctx.input.path);
}

export async function writeOutput(ctx: HandlerContext, rel: string, data: string | Uint8Array): Promise<string> {
  const full = path.join(ctx.outDir, ...rel.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, data);
  return rel;
}

export async function nonEmptyFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).size > 0;
  } catch {
    return false;
  }
}

/** JVM options for the Java-based tools. The tool's own settings go to the temp folder, not the user's home. */
export function jvmOptions(ctx: HandlerContext): string[] {
  return [
    '-Djava.awt.headless=true',
    '-Dfile.encoding=UTF-8',
    '-Dstdout.encoding=UTF-8',
    '-Dsun.stdout.encoding=UTF-8',
    `-Djava.io.tmpdir=${ctx.tempDir}`,
    `-Duser.home=${path.join(ctx.tempDir, 'home')}`,
    '-XX:+IgnoreUnrecognizedVMOptions',
  ];
}

export interface ToolRunOptions {
  /** Name used in log lines. */
  name: string;
  timeoutMs?: number | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  cwd?: string | undefined;
}

export function runTool(ctx: HandlerContext, command: string, args: string[], opts: ToolRunOptions): Promise<RunResult> {
  const { logger, processTimeoutMs } = ctx.env;
  const onText = lineSplitter((line) => {
    if (line.trim()) logger.trace(`${opts.name}: ${line}`);
  });
  return runProcess(command, {
    args,
    cwd: opts.cwd ?? ctx.tempDir,
    env: opts.env,
    timeoutMs: Math.min(opts.timeoutMs ?? processTimeoutMs, processTimeoutMs),
    signal: ctx.signal,
    onStdout: onText,
    onStderr: onText,
    logger,
  });
}

export function runJava(ctx: HandlerContext, java: ResolvedTool, javaArgs: string[], opts: ToolRunOptions): Promise<RunResult> {
  const home = path.join(ctx.tempDir, 'home');
  // Tools that keep settings in %APPDATA% (Windows) or $HOME get a throw-away one.
  const env: NodeJS.ProcessEnv = { ...process.env, APPDATA: home, LOCALAPPDATA: home, HOME: home, ...(opts.env ?? {}) };
  return fs.mkdir(home, { recursive: true }).then(() => runTool(ctx, java.path, [...jvmOptions(ctx), ...javaArgs], { ...opts, env }));
}

/** The last lines of a tool's output that say something, for a warning. */
export function tailText(r: RunResult, lines = 4): string {
  const text = `${r.stderr}\n${r.stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\s*at\s+[\w$.]+\(/.test(l));
  return text.slice(-lines).join(' ').slice(0, 600);
}
