import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';

/**
 * Kill a process and everything it started.
 *
 * Windows: `taskkill /PID <pid> /T /F` (by absolute path, not from PATH).
 * POSIX: the child was spawned `detached`, so it leads its own process group;
 * signalling the negative pid kills the whole group.
 */
export async function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    const taskkill = path.win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      try {
        const tk = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        tk.on('error', finish);
        tk.on('exit', finish);
        setTimeout(finish, 10_000).unref();
      } catch {
        finish();
      }
    });
    // In case taskkill was unavailable or the process ignored it.
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group may be gone already; fall back to the single process.
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}
