/**
 * Pure profile logic — no VS Code, no child processes, so it is unit-testable.
 *
 * A "profile" is a gcloud configuration (account + project + defaults) paired
 * with a saved Application Default Credentials file for that same account.
 * gcloud keeps one refresh token per account, so switching configurations
 * never needs a re-login. ADC is the exception: gcloud holds a single ADC file,
 * so the only way to switch library credentials without a browser round-trip is
 * to keep one saved copy per profile and point GOOGLE_APPLICATION_CREDENTIALS
 * at it. That is what this module computes.
 */
import * as path from 'node:path';

export interface GcloudConfiguration {
  name: string;
  isActive: boolean;
  account?: string;
  project?: string;
}

export interface ProfileOverride {
  configuration: string;
  name?: string;
  adcFile?: string;
}

export interface Profile {
  name: string;
  configuration: string;
  isActive: boolean;
  account?: string;
  project?: string;
  adcFile: string;
  adcExists: boolean;
}

export interface Resolved {
  profiles: Profile[];
  warnings: string[];
}

/** Parse the output of `gcloud config configurations list --format=json`. */
export function parseConfigurations(json: string): GcloudConfiguration[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    throw new Error(`gcloud returned non-JSON output: ${String(e)}`);
  }
  if (!Array.isArray(raw)) {
    throw new Error('gcloud config configurations list: expected a JSON array');
  }
  const out: GcloudConfiguration[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== 'string') continue;
    const props = (rec.properties ?? {}) as Record<string, Record<string, string> | undefined>;
    const core = props.core ?? {};
    out.push({
      name: rec.name,
      isActive: Boolean(rec.is_active),
      account: typeof core.account === 'string' ? core.account : undefined,
      project: typeof core.project === 'string' ? core.project : undefined,
    });
  }
  return out;
}

/**
 * What someone typed, as a name gcloud accepts for a configuration: small letters, digits and hyphens, starting with a
 * letter. "My Client" becomes "my-client"; without a single letter nothing is left.
 */
export function toConfigurationName(typed: string): string {
  return typed
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '');
}

export function expandHome(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

/** Convention: one saved ADC file per configuration, next to gcloud's own. */
export function defaultAdcPath(configDir: string, configuration: string): string {
  return path.join(configDir, `adc-${configuration}.json`);
}

/** Where gcloud keeps a configuration: one small settings file, named after it. */
export function configurationPath(configDir: string, configuration: string): string {
  return path.join(configDir, 'configurations', `config_${configuration}`);
}

/**
 * The profiles setting once configuration `from` is called `to`, or is deleted when there is no `to`. Its label goes,
 * because the new name takes its place; a credentials file that the setting names stays. An entry that was left under the
 * new name belonged to another profile, so it goes too.
 */
export function moveOverride(overrides: ProfileOverride[], from: string, to?: string): ProfileOverride[] {
  return overrides.flatMap((o) => {
    if (o?.configuration === from) return to && o.adcFile ? [{ configuration: to, adcFile: o.adcFile }] : [];
    return to && o?.configuration === to ? [] : [o];
  });
}

/** A name for a copy that nothing uses yet: work-2, then work-3. */
export function nameForCopy(name: string, taken: string[]): string {
  const base = toConfigurationName(name).replace(/-\d{1,2}$/, '');
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
}

export function resolveProfiles(
  discovered: GcloudConfiguration[],
  overrides: ProfileOverride[],
  configDir: string,
  home: string,
  exists: (p: string) => boolean,
): Resolved {
  const warnings: string[] = [];
  const byConfig = new Map<string, ProfileOverride>();
  for (const o of overrides) {
    if (o && typeof o.configuration === 'string') byConfig.set(o.configuration, o);
  }

  const profiles: Profile[] = discovered.map((c) => {
    const o = byConfig.get(c.name);
    const adcFile = o?.adcFile ? expandHome(o.adcFile, home) : defaultAdcPath(configDir, c.name);
    const label = o?.name?.trim();
    return {
      name: label || c.name,
      configuration: c.name,
      isActive: c.isActive,
      account: c.account,
      project: c.project,
      adcFile,
      adcExists: exists(adcFile),
    };
  });

  for (const o of byConfig.values()) {
    if (!discovered.some((c) => c.name === o.configuration)) {
      warnings.push(
        `Profile override "${o.name ?? o.configuration}" refers to gcloud configuration "${o.configuration}", which does not exist.`,
      );
    }
  }
  const seen = new Set<string>();
  for (const p of profiles) {
    if (seen.has(p.name)) warnings.push(`Two profiles are named "${p.name}"; labels must be unique.`);
    seen.add(p.name);
  }
  return { profiles, warnings };
}

/**
 * Environment injected into new terminals.
 *
 * GOOGLE_APPLICATION_CREDENTIALS always points at the profile's own ADC file,
 * even before that file has been saved. A missing file makes client libraries
 * fail with an error naming the path, which is the right outcome: falling
 * back to gcloud's shared default ADC would silently act as whichever account
 * signed in last.
 *
 * CLOUDSDK_ACTIVE_CONFIG_NAME is only pinned in per-window mode: in global
 * mode the configuration was activated with gcloud itself, and pinning it here
 * would make a manual `gcloud config configurations activate` in that terminal
 * silently do nothing. `project` is a per-window project override (also
 * per-window mode only); it never touches the shared configuration.
 * `quotaProject` goes with it: Google's client libraries then bill that project
 * instead of the one named in the credentials file, which other windows use too.
 */
export function envFor(profile: Profile, opts: { pinConfiguration: boolean; project?: string; quotaProject?: string }): Record<string, string> {
  const env: Record<string, string> = {};
  if (opts.pinConfiguration) env.CLOUDSDK_ACTIVE_CONFIG_NAME = profile.configuration;
  if (opts.project) env.CLOUDSDK_CORE_PROJECT = opts.project;
  if (opts.quotaProject) env.GOOGLE_CLOUD_QUOTA_PROJECT = opts.quotaProject;
  env.GOOGLE_APPLICATION_CREDENTIALS = profile.adcFile;
  return env;
}

/**
 * Whether a change in gcloud's config directory can affect the profile list.
 * Every gcloud call rewrites its token and credential caches there
 * (access_tokens.db, credentials.db, ...), so reacting to everything would
 * refresh every window on every gcloud command anywhere on the machine.
 * A null name means the platform did not say which file changed.
 */
export function isProfileStateFile(name: string | null): boolean {
  if (name === null) return true;
  const base = name.replace(/\\/g, '/').split('/').pop() ?? '';
  return base === 'active_config' || base === 'configurations' || /^adc-.*\.json$/.test(base);
}
