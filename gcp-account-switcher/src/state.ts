/**
 * Cross-window notification for global mode.
 *
 * gcloud's own active-configuration file is the source of truth for which
 * profile is active. This small state file exists only so that other open
 * windows notice a switch and refresh their status bar and terminal
 * environment. It is written atomically (tmp + rename) and watched per window.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SavedCredentials } from './signout';

export interface ActiveState {
  profile: string;
  configuration: string;
  updatedAt: string;
}

export function stateDir(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'gcp-account-switcher');
}

export function statePath(): string {
  return path.join(stateDir(), 'active.json');
}

export function readState(): ActiveState | undefined {
  try {
    const d = JSON.parse(fs.readFileSync(statePath(), 'utf8')) as Partial<ActiveState>;
    if (d && typeof d.profile === 'string' && typeof d.configuration === 'string') {
      return { profile: d.profile, configuration: d.configuration, updatedAt: String(d.updatedAt ?? '') };
    }
  } catch {
    /* missing or unreadable: treated as "no state" */
  }
  return undefined;
}

export function writeState(s: ActiveState): void {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = `${statePath()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, statePath());
}

/*
 * Machine-wide account health check.
 *
 * Every window checks credentials on startup and on focus, but gcloud, the
 * network and Google's token endpoints are shared by all of them. One window
 * runs the check and publishes the result here; the others reuse it while it
 * is fresh, and while a check is running they wait for it instead of starting
 * their own. The lock is a plain exclusive-create file; a claim nobody
 * released within HEALTH_LOCK_STALE_MS belongs to a window that is gone.
 */

/** How long one window's completed check serves every other window. */
export const HEALTH_TTL_MS = 15 * 60_000;
/** Longer than the slowest honest check (three 30 s gcloud timeouts in a row). */
export const HEALTH_LOCK_STALE_MS = 120_000;

export interface HealthCache<T> {
  checkedAt: number;
  results: T;
}

export function healthCachePath(): string {
  return path.join(stateDir(), 'account-health.json');
}

export function healthLockPath(): string {
  return path.join(stateDir(), 'account-health.lock');
}

/** The newest published check, if it is younger than `maxAgeMs` and not from a clock in the future. */
export function readHealthCache<T>(maxAgeMs = HEALTH_TTL_MS, now = Date.now()): HealthCache<T> | undefined {
  try {
    const d = JSON.parse(fs.readFileSync(healthCachePath(), 'utf8')) as Partial<HealthCache<T>>;
    if (typeof d.checkedAt === 'number' && Array.isArray(d.results) && now - d.checkedAt <= maxAgeMs && d.checkedAt <= now + 60_000) {
      return { checkedAt: d.checkedAt, results: d.results };
    }
  } catch {
    /* missing or unreadable: no shared result */
  }
  return undefined;
}

/** Tells one published check from the next without reading it: stat() moves no access time, so it wakes no other window. */
export function healthCacheStamp(): string | undefined {
  try {
    const s = fs.statSync(healthCachePath());
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return undefined;
  }
}

export function writeHealthCache<T>(c: HealthCache<T>): void {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = `${healthCachePath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(c)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, healthCachePath());
}

/**
 * Claim the right to run the check. Returns the release function, or
 * undefined while another window holds a live claim. A stale claim is taken
 * over. Two windows taking over the same stale claim at once can both win;
 * the cost is one duplicate check, so that race is tolerated rather than
 * locked against.
 */
export function claimHealthCheck(): (() => void) | undefined {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const lock = healthLockPath();
  const take = () => fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}\n`, { mode: 0o600, flag: 'wx' });
  try {
    take();
  } catch {
    let stale: boolean;
    try {
      stale = Date.now() - fs.statSync(lock).mtimeMs > HEALTH_LOCK_STALE_MS;
    } catch {
      stale = true; // released between our two calls
    }
    if (!stale) return undefined;
    try {
      fs.rmSync(lock, { force: true });
      take();
    } catch {
      return undefined;
    }
  }
  return () => fs.rmSync(lock, { force: true });
}

/**
 * Write a credentials file so that it is never readable by others, not even
 * briefly: it is written to a sibling created with mode 0600 and then renamed
 * into place. (On Windows the mode is ignored; the file inherits the
 * directory's ACL, which for the gcloud config dir is per-user.)
 */
function writePrivate(dest: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function copyPrivate(src: string, dest: string): void {
  writePrivate(dest, fs.readFileSync(src));
}

/**
 * Save the user sign-in in `src` as `dest`, which may be the same file, with
 * `quotaProject` as the project that pays for a program's calls to APIs that
 * bill their caller. Without one, such an API refuses the call, which beats
 * billing a project that nobody chose.
 */
export function saveSignIn(src: string, dest: string, quotaProject?: string): void {
  const signIn = JSON.parse(fs.readFileSync(src, 'utf8')) as Record<string, unknown>;
  writePrivate(dest, `${JSON.stringify({ ...signIn, quota_project_id: quotaProject }, null, 2)}\n`); // JSON leaves undefined out
}

/** A saved credentials file, or undefined when it is missing or unreadable. */
export function readCredentials(file: string): SavedCredentials | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as SavedCredentials;
  } catch {
    return undefined;
  }
}

/**
 * A summary of everything in gcloud's config directory that can change the
 * profile list: the active configuration, the configuration files and the
 * saved per-profile ADC files, each as size + modification time. Built from
 * stat() alone, so computing it reads no file and bumps no access time.
 * Modification times are whole milliseconds, rounded the way Node builds
 * Stats.mtime, so a timestamp written back from that Date compares equal.
 */
export function profileStateFingerprint(configDir: string): string {
  const stamp = (file: string): string => {
    try {
      const s = fs.statSync(file);
      return `${s.size}:${Math.round(s.mtimeMs)}`;
    } catch {
      return 'missing';
    }
  };
  const names = (dir: string, keep: (name: string) => boolean): string[] => {
    try {
      return fs.readdirSync(dir).filter(keep).sort();
    } catch {
      return [];
    }
  };
  const configurations = path.join(configDir, 'configurations');
  return [
    `active_config=${stamp(path.join(configDir, 'active_config'))}`,
    ...names(configurations, (n) => n.startsWith('config_')).map((n) => `configurations/${n}=${stamp(path.join(configurations, n))}`),
    ...names(configDir, (n) => /^adc-.*\.json$/.test(n)).map((n) => `${n}=${stamp(path.join(configDir, n))}`),
  ].join('\n');
}

/**
 * Watch a directory (not a file: files here are replaced by rename).
 * `filter`, when given, decides which changed names are worth a callback.
 * A callback means "something happened here", not "something changed": on
 * Windows the watch also fires when a file is merely read (NTFS updates its
 * access time), so callers compare profileStateFingerprint() before acting.
 */
export function watchDir(
  dir: string,
  onChange: () => void,
  debounceMs = 250,
  filter?: (name: string | null) => boolean,
): { dispose(): void } {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let timer: NodeJS.Timeout | undefined;
  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(dir, (_event, name) => {
      if (filter && !filter(name === null ? null : String(name))) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(onChange, debounceMs);
    });
    watcher.on('error', () => {
      /* a vanished directory just means no more notifications */
    });
  } catch {
    watcher = undefined;
  }
  return {
    dispose() {
      if (timer) clearTimeout(timer);
      watcher?.close();
    },
  };
}
