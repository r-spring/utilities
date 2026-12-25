import * as fs from 'node:fs';
import { run } from './gcloud';

export type CredentialState = 'valid' | 'sign-in-required' | 'signed-out' | 'unknown';
export interface CredentialCheck {
  state: CredentialState;
  detail: string;
}

/** gcloud holds no sign-in for the account. Not a fault: this is what signing out on purpose looks like. */
export const SIGNED_OUT: CredentialCheck = { state: 'signed-out', detail: 'Not signed in on this computer.' };

/** Addresses in settings are typed by hand, so capitals may differ from the ones gcloud stored. */
export const sameAccount = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Network and permission failures are not evidence of an expired login. */
export function credentialFailure(error: unknown): CredentialCheck {
  const message = error instanceof Error ? error.message : String(error);
  if (/invalid_grant|reauthentication|reauthenticate|invalid_rapt|revoked|no (?:active |valid |stored )?credentials|does not have (?:any )?(?:valid )?credentials|not logged in|do not currently have an active account|login required|refresh token.*expired/i.test(message)) {
    return { state: 'sign-in-required', detail: 'Google requires a new sign-in.' };
  }
  return { state: 'unknown', detail: 'Could not verify credentials. Check the connection and retry; no sign-out was performed.' };
}

export async function storedAccounts(gcloud: string): Promise<string[]> {
  const rows = JSON.parse(await run(gcloud, ['auth', 'list', '--format=json', '--quiet'])) as { account?: unknown }[];
  return rows.flatMap(row => typeof row.account === 'string' ? [row.account] : []);
}

export async function checkCli(gcloud: string, account: string): Promise<CredentialCheck> {
  try {
    const expiry = await run(gcloud, ['config', 'config-helper', '--force-auth-refresh', `--account=${account}`,
      '--format=value(credential.token_expiry)', '--quiet'], { timeoutMs: 30_000, sensitive: true });
    if (!(Date.parse(expiry.trim()) > Date.now())) return { state: 'unknown', detail: 'Google did not return a current credential expiry.' };
    return { state: 'valid', detail: 'Google accepted a fresh credential refresh.' };
  } catch (error) {
    return credentialFailure(error);
  }
}

/** Verify the identity before saving ADC under an account's profile name. */
export async function checkAdc(gcloud: string, account: string, file: string): Promise<CredentialCheck> {
  if (!fs.existsSync(file)) return { state: 'sign-in-required', detail: 'No saved application credentials for this profile.' };
  try {
    const token = (await run(gcloud, ['auth', 'application-default', 'print-access-token', '--quiet'],
      { adcFile: file, timeoutMs: 30_000, sensitive: true })).trim();
    if (!token || /\s/.test(token)) return { state: 'unknown', detail: 'Google did not return a usable application token.' };
    const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return { state: 'unknown', detail: 'Application credentials refreshed, but Google could not confirm the account identity.' };
    const identity = await response.json() as { email?: string };
    if (!identity.email) return { state: 'unknown', detail: 'Application credentials refreshed, but no account identity was returned.' };
    if (!sameAccount(identity.email, account)) {
      return { state: 'sign-in-required', detail: 'The saved application credentials belong to a different account.' };
    }
    return { state: 'valid', detail: 'Application credentials refreshed and account identity matched.' };
  } catch (error) {
    return credentialFailure(error);
  }
}
