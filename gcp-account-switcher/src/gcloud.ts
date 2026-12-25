import { ExecFileOptions, execFile } from 'node:child_process';
import { Asset, SOFT_DELETE_TYPES, parseAssets, parseDeletedNames } from './assets';
import { GcloudConfiguration, parseConfigurations } from './profiles';

export class GcloudError extends Error {}

export interface RunOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  /** Pin this gcloud configuration for the call (CLOUDSDK_ACTIVE_CONFIG_NAME). */
  configuration?: string;
  /** Only for an explicit per-profile ADC probe. Never inherited from the host. */
  adcFile?: string;
  sensitive?: boolean;
  /** Extra environment for this one call. */
  env?: Record<string, string>;
}

/**
 * The extension host may itself have been launched from a shell that pinned
 * CLOUDSDK_ACTIVE_CONFIG_NAME. Strip it so, unless a caller pins one
 * explicitly, we always read and write gcloud's real, machine-wide active
 * configuration.
 */
function hostEnv(configuration?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CLOUDSDK_ACTIVE_CONFIG_NAME;
  // gcloud's own auth never reads this, but `auth application-default` commands warn or prompt when it is set.
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  // Google's library would send this along when gcloud asks whether an account may bill a project, and bill the question to it.
  delete env.GOOGLE_CLOUD_QUOTA_PROJECT;
  if (configuration) env.CLOUDSDK_ACTIVE_CONFIG_NAME = configuration;
  return env;
}

/**
 * On Windows gcloud is `gcloud.cmd`, which Node will not execFile directly, so
 * the call goes through cmd.exe. Every argument is double-quoted; the few
 * characters cmd.exe still interprets inside quotes are refused rather than
 * escaped. The extension only ever passes gcloud flags, project IDs and
 * configuration names, none of which contain them.
 *
 * The command itself is quoted only when it needs it. cmd.exe does find a
 * quoted bare name such as "gcloud" on PATH, but then leaves %~dp0 as the
 * current directory, so gcloud.cmd looks for <cwd>\..\lib\gcloud.py and fails.
 * Unquoted, %~dp0 is the script's own directory.
 */
export function winCommandLine(command: string, args: string[], around: (cmdline: string) => string = (c) => c): string {
  const check = (a: string) => {
    if (/["%!\r\n\0]/.test(a)) throw new GcloudError(`refusing to pass ${JSON.stringify(a)} through cmd.exe`);
    return a;
  };
  const quote = (a: string) => `"${check(a)}"`;
  const cmd = /[\s&|<>^()=;,]/.test(command) ? quote(command) : check(command);
  return `/d /v:off /s /c "${around([cmd, ...args.map(quote)].join(' '))}"`;
}

/** Spawn target for gcloud on this platform: the binary itself, or cmd.exe wrapping it on Windows. */
export function gcloudCommand(gcloud: string, args: string[]): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform !== 'win32') return { file: gcloud, args, verbatim: false };
  return { file: comSpec(), args: [winCommandLine(gcloud, args)], verbatim: true };
}

export function comSpec(): string {
  return process.env.ComSpec || 'cmd.exe';
}

export function run(gcloud: string, args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    let cmd;
    try {
      cmd = gcloudCommand(gcloud, args);
    } catch (e) {
      reject(e);
      return;
    }
    const options: ExecFileOptions = {
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
      env: { ...hostEnv(opts.configuration), ...opts.env, ...(opts.adcFile ? { GOOGLE_APPLICATION_CREDENTIALS: opts.adcFile } : {}) },
      windowsVerbatimArguments: cmd.verbatim,
      windowsHide: true,
    };
    execFile(cmd.file, cmd.args, options, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || (opts.sensitive ? 'Credential command failed without diagnostic output' : err.message) || '').toString().trim();
        reject(new GcloudError(`${gcloud} ${args.slice(0, 3).join(' ')} failed: ${detail}`));
        return;
      }
      resolve(stdout.toString());
    });
  });
}

export async function listConfigurations(gcloud: string): Promise<GcloudConfiguration[]> {
  return parseConfigurations(await run(gcloud, ['config', 'configurations', 'list', '--format=json']));
}

export async function globalConfigDir(gcloud: string): Promise<string> {
  const dir = (await run(gcloud, ['info', '--format=value(config.paths.global_config_dir)'])).trim();
  if (!dir) throw new GcloudError('gcloud did not report its configuration directory');
  return dir;
}

export async function activateConfiguration(gcloud: string, name: string): Promise<void> {
  await run(gcloud, ['config', 'configurations', 'activate', name]);
}

/** Make an empty configuration without making it the active one. */
export async function createConfiguration(gcloud: string, name: string): Promise<void> {
  await run(gcloud, ['config', 'configurations', 'create', name, '--no-activate', '--quiet', '--verbosity=error']);
}

/**
 * End an account's gcloud sign-in: Google revokes it, then gcloud deletes the
 * credential it stored.
 *
 * Two things gcloud does here need care. If the account is the active
 * configuration's, gcloud blanks core/account there before it contacts Google,
 * so a sign-out that then failed would still leave a broken profile; naming
 * another account for this one call leaves every configuration alone. And its
 * error text quotes the request it made, refresh token included, so that text
 * must never be shown or logged.
 */
export async function revokeAccount(gcloud: string, account: string): Promise<void> {
  try {
    await run(gcloud, ['auth', 'revoke', account, '--quiet'], { timeoutMs: 60_000, env: { CLOUDSDK_CORE_ACCOUNT: 'signing-out' } });
  } catch {
    throw new GcloudError(`Could not sign out of ${account}, so nothing was changed. Check your internet connection and try again.`);
  }
}

/** Delete configurations, none of which may be the active one: gcloud refuses that. */
export async function deleteConfigurations(gcloud: string, names: string[]): Promise<void> {
  if (names.length) await run(gcloud, ['config', 'configurations', 'delete', ...names, '--quiet']);
}

/** Leave a configuration in place, but without its account. */
export async function clearAccount(gcloud: string, configuration: string): Promise<void> {
  await run(gcloud, ['config', 'unset', 'account', `--configuration=${configuration}`, '--quiet', '--verbosity=error']);
}

/** Set core/project on one configuration without touching which one is active. */
export async function setProject(gcloud: string, configuration: string, project: string): Promise<void> {
  await run(gcloud, ['config', 'set', 'project', project, `--configuration=${configuration}`, '--quiet', '--verbosity=error']);
}

/**
 * Point the default ADC file's quota project at `project`: the project that Google counts, and for some APIs bills, its
 * calls to. gcloud first asks whether the account may use the project that way. It knows only one ADC file, the shared
 * one in its own directory; `configDir` stands in for that directory, so that another file can take its place.
 */
export async function setAdcQuotaProject(gcloud: string, project: string, configuration?: string, configDir?: string): Promise<void> {
  await run(gcloud, ['auth', 'application-default', 'set-quota-project', project, '--quiet', '--verbosity=error'], {
    configuration,
    timeoutMs: 60_000,
    env: configDir ? { CLOUDSDK_CONFIG: configDir, CLOUDSDK_CORE_DISABLE_USAGE_REPORTING: 'true' } : undefined,
  });
}

export interface ProjectRef {
  projectId: string;
  name: string;
}

export async function listProjects(gcloud: string, configuration?: string): Promise<ProjectRef[]> {
  const out = await run(gcloud, ['projects', 'list', '--format=json', '--quiet', '--verbosity=error'], {
    configuration,
    timeoutMs: 60_000,
  });
  const raw = JSON.parse(out) as Array<Record<string, unknown>>;
  return raw
    .filter((p) => typeof p.projectId === 'string')
    .map((p) => ({ projectId: String(p.projectId), name: typeof p.name === 'string' ? p.name : String(p.projectId) }))
    .sort((a, b) => a.projectId.localeCompare(b.projectId));
}

export async function enableService(gcloud: string, project: string, service: string, configuration?: string): Promise<void> {
  await run(gcloud, ['services', 'enable', service, `--project=${project}`, '--quiet', '--verbosity=error'], {
    configuration,
    timeoutMs: 180_000,
  });
}

/** Hard cap on one listing; the tree says so when it is hit. Cloud Run revisions alone can run into the thousands. */
export const ASSET_LIMIT = 5000;

export async function searchAssets(
  gcloud: string,
  project: string,
  configuration?: string,
): Promise<{ assets: Asset[]; truncated: boolean; deletedHidden: number }> {
  const common = [
    'asset',
    'search-all-resources',
    `--scope=projects/${project}`,
    // Quota is charged to the project being listed, so enabling the Cloud
    // Asset API *there* is sufficient — not on whatever quota project the
    // configuration happens to carry.
    `--billing-project=${project}`,
    '--format=json',
    '--quiet',
    '--verbosity=error',
  ];
  const out = await run(gcloud, [...common, '--page-size=500', `--limit=${ASSET_LIMIT}`], {
    configuration,
    timeoutMs: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const all = parseAssets(out);
  const truncated = all.length >= ASSET_LIMIT;

  // Soft-deleted resources are still listed; look up deletion only for the types that have it.
  const softTypes = SOFT_DELETE_TYPES.filter((t) => all.some((a) => a.assetType === t));
  if (!softTypes.length) return { assets: all, truncated, deletedHidden: 0 };
  let deleted: Set<string>;
  try {
    deleted = parseDeletedNames(
      await run(gcloud, [...common, `--asset-types=${softTypes.join(',')}`, '--read-mask=name,versionedResources', '--page-size=500'], {
        configuration,
        timeoutMs: 120_000,
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch {
    // Not worth failing the whole listing over; deleted keys simply stay visible.
    return { assets: all, truncated, deletedHidden: 0 };
  }
  const assets = all.filter((a) => !deleted.has(a.name));
  return { assets, truncated, deletedHidden: all.length - assets.length };
}
