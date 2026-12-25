/**
 * Which files hold an account's sign-in, or one profile's. Pure logic (no VS
 * Code, no child processes), so it is unit-testable.
 */
import * as path from 'node:path';
import { Profile } from './profiles';

/** gcloud's own Application Default Credentials file, shared by every tool on the machine. */
export const SHARED_ADC = 'application_default_credentials.json';

/** The only fields of a saved credentials file that this extension looks at. */
export interface SavedCredentials {
  type?: unknown;
  refresh_token?: unknown;
  quota_project_id?: unknown;
}

const key = (file: string) => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));

export const sameFile = (a: string, b: string) => key(a) === key(b);

type Read = (file: string) => SavedCredentials | undefined;

/**
 * The saved copies that only the profiles picked by `goes` use, with the
 * sign-in each one holds. A service account key that a profile's adcFile points
 * at is the user's own file and is never among them, and neither is a file that
 * a profile that stays also uses.
 */
function ownSignIns(goes: (p: Profile) => boolean, profiles: Profile[], sharedFile: string, read: Read): { file: string; signIn: unknown }[] {
  const keep = new Set([sharedFile, ...profiles.filter((p) => !goes(p)).map((p) => p.adcFile)].map(key));
  const files = new Map<string, { file: string; signIn: unknown }>();
  for (const { adcFile } of profiles.filter(goes)) {
    const saved = keep.has(key(adcFile)) ? undefined : read(adcFile);
    if (saved?.type === 'authorized_user') files.set(key(adcFile), { file: adcFile, signIn: saved.refresh_token });
  }
  return [...files.values()];
}

/**
 * The credential files that go when `account` signs out: its profiles' own
 * saved copies. gcloud's shared file does not say whose it is (its "account"
 * field is empty), so it goes only when it holds the very sign-in that one of
 * those copies holds.
 */
export function credentialFiles(account: string, profiles: Profile[], sharedFile: string, read: Read): string[] {
  const own = ownSignIns((p) => p.account === account, profiles, sharedFile, read);
  const shared = read(sharedFile)?.refresh_token;
  return [...own.map((o) => o.file), ...(shared && own.some((o) => o.signIn === shared) ? [sharedFile] : [])];
}

/** The saved copy that goes with one profile, if it has one of its own. The account stays signed in, so nothing else goes. */
export function profileCredentials(profile: Profile, profiles: Profile[], sharedFile: string, read: Read): string | undefined {
  return ownSignIns((p) => p.configuration === profile.configuration, profiles, sharedFile, read)[0]?.file;
}
