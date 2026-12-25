/**
 * Which files hold an account's sign-in. Pure logic (no VS Code, no child
 * processes), so it is unit-testable.
 */
import * as path from 'node:path';
import { Profile } from './profiles';

/** gcloud's own Application Default Credentials file, shared by every tool on the machine. */
export const SHARED_ADC = 'application_default_credentials.json';

/** The only fields of a saved credentials file that a sign-out looks at. */
export interface SavedCredentials {
  type?: unknown;
  refresh_token?: unknown;
}

const key = (file: string) => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));

/**
 * The credential files that go when `account` signs out.
 *
 * Its profiles' saved copies go when they are user sign-ins. A service account
 * key that a profile's adcFile points at is the user's own file and stays, and
 * so does a file that another account's profile also uses.
 *
 * gcloud's shared file does not say whose it is (its "account" field is empty),
 * so it goes only when it holds the very sign-in that one of those copies holds.
 */
export function credentialFiles(
  account: string,
  profiles: Profile[],
  sharedFile: string,
  read: (file: string) => SavedCredentials | undefined,
): string[] {
  const keep = new Set([sharedFile, ...profiles.filter((p) => p.account !== account).map((p) => p.adcFile)].map(key));
  const files = new Map<string, string>();
  const signIns = new Set<unknown>();
  for (const { adcFile } of profiles.filter((p) => p.account === account)) {
    const saved = keep.has(key(adcFile)) ? undefined : read(adcFile);
    if (saved?.type !== 'authorized_user') continue;
    files.set(key(adcFile), adcFile);
    signIns.add(saved.refresh_token);
  }
  const shared = read(sharedFile)?.refresh_token;
  if (shared && signIns.has(shared)) files.set(key(sharedFile), sharedFile);
  return [...files.values()];
}
