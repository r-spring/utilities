import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeRunFailure, runProcess } from '../src/core/process/run.js';
import { tempDir, writeFile } from './helpers/tmp.js';

const node = process.execPath;
const isWin = process.platform === 'win32';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitGone(pid: number, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !alive(pid);
}

// Leftovers to clean up if a test fails before the tree is killed.
const strays: number[] = [];
afterEach(() => {
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
});

/** A child that starts a grandchild, prints its pid, then waits forever. */
const TREE_SCRIPT = [
  "const { spawn } = require('node:child_process');",
  "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
  "process.stdout.write('GRANDCHILD ' + g.pid + '\\n');",
  'setInterval(() => {}, 1000);',
].join('\n');

function grandchildWatcher(onPid: (pid: number) => void): (text: string) => void {
  let buf = '';
  return (text) => {
    buf += text;
    const m = /GRANDCHILD (\d+)\n/.exec(buf);
    if (m) {
      buf = '';
      const pid = Number(m[1]);
      strays.push(pid);
      onPid(pid);
    }
  };
}

describe('runProcess', () => {
  it('returns stdout and exit code 0', async () => {
    const r = await runProcess(node, { args: ['-e', 'console.log("hello " + process.argv[1])', 'world'], timeoutMs: 30_000 });
    expect(r.ok).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('hello world');
    expect(r.error).toBeUndefined();
  });

  it('reports a non-zero exit code with the error output', async () => {
    const r = await runProcess(node, { args: ['-e', 'process.stderr.write("bad things\\n"); process.exit(3)'], timeoutMs: 30_000 });
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toBe('bad things\n');
    const msg = describeRunFailure(r, 'Tool');
    expect(msg).toContain('exited with code 3');
    expect(msg).toContain('bad things');
  });

  it('returns the spawn error instead of throwing when the program is missing', async () => {
    const dir = await tempDir();
    const r = await runProcess(path.join(dir, 'no-such-program'), { timeoutMs: 30_000 });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('ENOENT');
    expect(r.error?.message).toMatch(/no-such-program/);
    expect(describeRunFailure(r, 'Ghidra')).toMatch(/not found/);
  });

  it('does not start when already cancelled', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await runProcess(node, { args: ['-e', ''], timeoutMs: 30_000, signal: ac.signal });
    expect(r.cancelled).toBe(true);
    expect(r.ok).toBe(false);
  });

  it('keeps only the tail of very long output', async () => {
    const r = await runProcess(node, {
      args: ['-e', 'process.stdout.write("x".repeat(200000) + "END")'],
      timeoutMs: 30_000,
      maxCapture: 1000,
    });
    expect(r.ok).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(1000);
    expect(r.stdout.endsWith('END')).toBe(true);
    expect(r.stdoutTruncated).toBe(true);
  });

  it('decodes UTF-8 split across chunks', async () => {
    const r = await runProcess(node, {
      args: ['-e', 'process.stdout.write(Buffer.from([0xe2])); setTimeout(() => process.stdout.write(Buffer.from([0x82, 0xac, 0x0a])), 100)'],
      timeoutMs: 30_000,
    });
    expect(r.stdout).toBe('€\n');
  });

  it('cancel kills the whole process tree', async () => {
    const ac = new AbortController();
    let grandchild: number | undefined;
    const t0 = Date.now();
    const r = await runProcess(node, {
      args: ['-e', TREE_SCRIPT],
      timeoutMs: 60_000,
      signal: ac.signal,
      onStdout: grandchildWatcher((pid) => {
        grandchild = pid;
        ac.abort();
      }),
    });
    expect(r.cancelled).toBe(true);
    expect(r.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(grandchild).toBeDefined();
    expect(await waitGone(grandchild as number)).toBe(true);
  });

  it('timeout kills the whole process tree', async () => {
    let grandchild: number | undefined;
    const r = await runProcess(node, {
      args: ['-e', TREE_SCRIPT],
      timeoutMs: 3000,
      onStdout: grandchildWatcher((pid) => {
        grandchild = pid;
      }),
    });
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
    expect(describeRunFailure(r, 'JADX', 3000)).toMatch(/ran too long/);
    expect(grandchild).toBeDefined();
    expect(await waitGone(grandchild as number)).toBe(true);
  });
});

describe.runIf(isWin)('Windows batch files', () => {
  async function echoBat(): Promise<string> {
    const dir = await tempDir();
    const js = await writeFile(dir, 'echo-args.js', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    return writeFile(dir, 'echo args.bat', `@"${node}" "${js}" %*\r\n`);
  }

  it('passes arguments through cmd.exe exactly', async () => {
    const bat = await echoBat();
    const args = ['plain', 'with space', 'a&b|c<d>e(f)', 'trailing\\', 'ünïcödé', '', 'semi;colon,comma=eq'];
    const r = await runProcess(bat, { args, timeoutMs: 30_000 });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.stdout)).toEqual(args);
  });

  it('refuses an argument cmd.exe would expand', async () => {
    const bat = await echoBat();
    const r = await runProcess(bat, { args: ['100%'], timeoutMs: 30_000 });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('UNSAFE_ARGUMENT');
    expect(describeRunFailure(r, 'Ghidra')).toMatch(/percent sign/);
  });
});
