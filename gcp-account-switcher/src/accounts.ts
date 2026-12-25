import * as vscode from 'vscode';
import { CredentialCheck, CredentialState, SIGNED_OUT, checkAdc, checkCli, sameAccount, storedAccounts } from './auth';
import { Profile, nameForCopy } from './profiles';
import { HEALTH_LOCK_STALE_MS, HealthCache, claimHealthCheck, healthCacheStamp, readHealthCache, writeHealthCache } from './state';

export interface AccountHealth {
  account: string;
  cli: CredentialCheck;
  profiles: { profile: Profile; adc: CredentialCheck }[];
}
export interface CheckOptions {
  /** Report the outcome even when nothing needs attention (the manual command). */
  notify?: boolean;
  /** Run gcloud now, even if another window published a check in the last 15 minutes. */
  force?: boolean;
}
/** How a removed account is taken off the gcloud configurations that name it. */
export interface Removal {
  /** The configurations the person agreed to delete, with their settings. Any other one stays, without an account. */
  erase: string[];
  /** The profile that takes over, when the active one belongs to the account. */
  next?: Profile;
}
export interface Added {
  account: string;
  profile: Profile;
  /** It became the active profile, because the active one had no account. */
  active: boolean;
}
interface Host {
  gcloud: string;
  profiles: Profile[];
  refresh(): Promise<void>;
  /** Ask for a name, sign in and set up the profile. Undefined, with nothing left behind, when that was not finished. */
  addAccount(): Promise<Added | undefined>;
  signIn(account: string, profiles: Profile[]): Promise<boolean>;
  /** End the account's sign-in on this computer. Throws, with nothing changed, when Google cannot be told. */
  signOut(account: string): Promise<void>;
  /** Take a signed-out account off every configuration and setting that names it. */
  forget(account: string, how: Removal): Promise<void>;
  /** The profile this window uses. */
  current(): Profile | undefined;
  /** The profile called `name`, or the one that is picked. */
  pick(placeHolder: string, name?: unknown): Promise<Profile | undefined>;
  askProfileName(ask: vscode.InputBoxOptions, about?: { current?: Profile }): Promise<string | undefined>;
  pickProject(profile: Profile, options?: vscode.QuickPickOptions): Promise<string | undefined>;
  /** The saved credentials file that goes when this profile is deleted, if there is one. */
  savedFor(profile: Profile): string | undefined;
  renameProfile(profile: Profile, name: string): Promise<void>;
  /** A second profile for the same account, for `project` when that is a different one. */
  copyProfile(profile: Profile, name: string, project?: string): Promise<void>;
  /** `next` takes over when the profile is the active one. */
  deleteProfile(profile: Profile, next?: Profile): Promise<void>;
}
type Row = AccountHealth | { account: string; label: string; check: CredentialCheck; profile?: Profile };
const labels: Record<CredentialState, string> = {
  valid: 'Valid', 'sign-in-required': 'Sign in needed', 'signed-out': 'Signed out', unknown: 'Not verified',
};
const icons: Record<CredentialState, string> = {
  valid: 'pass', 'sign-in-required': 'warning', 'signed-out': 'circle-slash', unknown: 'question',
};

/** Nothing left to sign out of: no gcloud sign-in and no saved application credentials. */
const isSignedOut = (row: AccountHealth) => row.cli.state === 'signed-out' && !row.profiles.some(p => p.profile.adcExists);

/** What ending a sign-in means beyond this computer, and what it takes to come back. */
const consequence = (account: string) => account.endsWith('.gserviceaccount.com')
  ? 'This is a service account: to use it here again you need its key file.'
  : 'Google ends the sign-in too, so gcloud on your other computers may also ask you to sign in to this account again.';

/** Native tree and commands, shared by Windows and remote extension hosts. */
export class AccountsProvider implements vscode.TreeDataProvider<Row>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Row | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  results: AccountHealth[] = [];
  private checking: Promise<void> | undefined;
  private repairing = false;
  private checkedAt = 0;
  /** The published check this window last looked at; see adoptNewer(). */
  private seenStamp: string | undefined;
  private error = '';
  private lastWarning = '';
  private readonly status = vscode.window.createStatusBarItem('gcpAccountSwitcher.accounts', vscode.StatusBarAlignment.Left, 98);
  private readonly focus: vscode.Disposable;

  constructor(private readonly host: Host) {
    this.status.name = 'GCP account sign-in health';
    this.status.command = 'gcpAccountSwitcher.accounts.show';
    this.status.text = '$(shield) GCP: not checked';
    this.status.show();
    this.focus = vscode.window.onDidChangeWindowState(state => {
      if (state.focused && Date.now() - this.checkedAt > 15 * 60_000) void this.check();
    });
  }

  check(opts: CheckOptions = {}): Promise<void> {
    if (this.checking) return this.checking;
    this.checking = this.performCheck(opts).finally(() => { this.checking = undefined; });
    return this.checking;
  }

  /**
   * Every window checks on startup and on focus, but only one of them needs
   * to run gcloud: a finished check is published for the whole machine and
   * reused for 15 minutes, and while one window is checking the others wait
   * for its result instead of racing it with their own dozen gcloud calls.
   */
  private async performCheck({ notify = false, force = false }: CheckOptions): Promise<void> {
    if (!force) {
      const shared = readHealthCache<AccountHealth[]>();
      if (shared) return this.adopt(shared);
    }
    let release = claimHealthCheck();
    if (!release && !force) {
      const shared = await this.awaitSharedResult();
      if (shared) return this.adopt(shared);
      release = claimHealthCheck();
    }
    this.status.text = '$(sync~spin) Checking GCP accounts';
    try {
      await this.host.refresh();
      const stored = await storedAccounts(this.host.gcloud);
      const managed = vscode.workspace.getConfiguration('gcpAccountSwitcher').get<string[]>('managedAccounts') ?? [];
      const known = [...stored, ...this.host.profiles.flatMap(p => p.account ? [p.account] : [])];
      // The setting is typed by hand. Profiles are matched by gcloud's own spelling, so list the account by that.
      const accounts = [...new Set(managed.length ? managed.map(m => known.find(k => sameAccount(k, m)) ?? m) : known)].sort();
      this.results = await Promise.all(accounts.map(async account => {
        const signedIn = stored.some(s => sameAccount(s, account));
        return {
          account,
          cli: signedIn ? await checkCli(this.host.gcloud, account) : SIGNED_OUT,
          profiles: await Promise.all(this.host.profiles.filter(p => p.account === account).map(async profile => ({
            profile, adc: signedIn || profile.adcExists ? await checkAdc(this.host.gcloud, account, profile.adcFile) : SIGNED_OUT,
          }))),
        };
      }));
      this.error = '';
      this.checkedAt = Date.now();
      try {
        writeHealthCache({ checkedAt: this.checkedAt, results: this.results });
      } catch {
        /* other windows then simply check for themselves */
      }
      this.render(notify, false);
    } catch {
      this.results = [];
      this.error = 'Could not read Google accounts. Check the SDK setting and retry.';
      this.status.text = '$(question) GCP: check unavailable';
      this.status.tooltip = this.error;
    } finally {
      release?.();
    }
    this.changed.fire(undefined);
  }

  /** Another window's finished check: show it here without running gcloud. That window already raised any warning. */
  private adopt(shared: HealthCache<AccountHealth[]>): void {
    this.results = shared.results;
    this.checkedAt = shared.checkedAt;
    this.error = '';
    this.render(false, true);
    this.changed.fire(undefined);
  }

  /**
   * Another window published a newer check, after a sign-out there for
   * example: show it here too. The file is read only when it changed, because
   * on Windows a read alone sets off every window's directory watch again.
   */
  adoptNewer(): void {
    const stamp = healthCacheStamp();
    if (this.checking || stamp === this.seenStamp) return;
    this.seenStamp = stamp;
    const shared = readHealthCache<AccountHealth[]>();
    if (shared && shared.checkedAt > this.checkedAt) this.adopt(shared);
  }

  /** Poll for the result of the check another window is running; give up when its claim would count as stale. */
  private async awaitSharedResult(): Promise<HealthCache<AccountHealth[]> | undefined> {
    const started = Date.now();
    while (Date.now() - started < HEALTH_LOCK_STALE_MS) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const shared = readHealthCache<AccountHealth[]>();
      if (shared && shared.checkedAt >= started - 1000) return shared;
    }
    return undefined;
  }

  private render(notify: boolean, shared: boolean): void {
    const bad = this.results.filter(r => this.needsSignIn(r));
    const unknown = this.results.some(r => r.cli.state === 'unknown' || r.profiles.some(p => p.adc.state === 'unknown'));
    const out = this.results.filter(r => r.cli.state === 'signed-out').length;
    const checked = this.results.length - out;
    const summary = [checked && `${checked} account${checked === 1 ? '' : 's'} checked`, out && `${out} signed out`].filter(Boolean).join(', ');
    this.status.text = bad.length ? `$(warning) GCP: ${bad.length} need${bad.length === 1 ? 's' : ''} sign-in`
      : unknown ? '$(question) GCP: check incomplete' : `$(shield) GCP: ${summary || 'no accounts'}`;
    this.status.backgroundColor = bad.length ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.status.tooltip = `Last checked ${new Date(this.checkedAt).toLocaleTimeString()}${shared ? ' by another window' : ''}. Open Accounts for CLI and application credential results.`;
    const warning = bad.map(r => r.account).join(', ');
    if (shared) {
      // One warning per check for the whole machine, not one per window.
      this.lastWarning = warning;
      return;
    }
    if (bad.length && (notify || warning !== this.lastWarning)) {
      this.lastWarning = warning;
      void vscode.window.showWarningMessage(`Google sign-in is needed for: ${warning}.`, 'Repair sign-ins').then(choice => {
        if (choice) void this.repair();
      });
    } else if (notify && !this.results.length) {
      void vscode.window.showInformationMessage('No Google account is set up yet.', 'Add Account').then(choice => {
        if (choice) void this.add();
      });
    } else if (notify) {
      void vscode.window.showInformationMessage(unknown ? 'Some Google credentials could not be verified. See GCP Accounts.'
        : checked ? 'All checked Google credentials are valid.'
        : 'No Google account is signed in. Sign in to one in GCP Accounts.');
    }
    if (!bad.length) this.lastWarning = '';
  }

  /** An account that was signed out on purpose is not a fault: nobody is asked to repair it. */
  private needsSignIn(row: AccountHealth): boolean {
    if (row.cli.state === 'signed-out') return false;
    return row.cli.state === 'sign-in-required' || row.profiles.some(p => p.adc.state === 'sign-in-required');
  }

  private stateOf(row: AccountHealth): CredentialState {
    if (this.needsSignIn(row)) return 'sign-in-required';
    if (row.cli.state === 'signed-out') return 'signed-out';
    return row.profiles.some(p => p.adc.state === 'unknown') ? 'unknown' : row.cli.state;
  }

  async repair(account?: string): Promise<void> {
    if (this.repairing) return;
    this.repairing = true;
    try {
      await this.check({ force: true });
      const targets = this.results.filter(r => account ? r.account === account : this.needsSignIn(r));
      for (let i = 0; i < targets.length; i++) {
        const row = targets[i];
        void vscode.window.showInformationMessage(`Google sign-in ${i + 1} of ${targets.length}: ${row.account}. Complete the browser prompt; the next account follows automatically.`);
        if (!await this.host.signIn(row.account, row.profiles.map(p => p.profile))) break;
      }
      await this.check({ force: true });
    } finally { this.repairing = false; }
  }

  /** Add an account, then look again, so that the list shows it with what really works. */
  async add(): Promise<void> {
    let added: Added | undefined;
    let failure = '';
    try {
      added = await this.host.addAccount();
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }
    if (!added && !failure) return;
    await this.checking; // a check that was already running may have read the old state
    await this.check({ force: true });
    if (failure) void vscode.window.showErrorMessage(`GCP Account Switcher: ${failure}`);
    if (!added) return;
    const { account, profile, active } = added;
    const done = `Added ${account} as "${profile.name}".`;
    if (active) void vscode.window.showInformationMessage(`${done} It is the active profile now.`);
    else this.offerSwitch(done, profile.configuration);
  }

  private offerSwitch(done: string, configuration: string): void {
    void vscode.window.showInformationMessage(done, 'Switch to It').then(choice => {
      if (choice) void vscode.commands.executeCommand('gcpAccountSwitcher.switch', configuration);
    });
  }

  /** Sign an account out on this computer. Its profiles stay, so signing in again brings everything back. */
  async signOut(account?: string): Promise<void> {
    const target = account ?? await this.pickAccount('Sign out of which account?', r => !isSignedOut(r));
    if (!target) return;
    const yes = 'Sign Out';
    const choice = await vscode.window.showWarningMessage(`Sign out of ${target}?`, {
      modal: true,
      detail: ['gcloud and your code stop using this account on this computer, and the application credentials saved for it are deleted. Its profiles and projects stay.',
        consequence(target)].join('\n\n'),
    }, yes);
    if (choice !== yes) return;
    await this.apply(`Signing out of ${target}…`, `Signed out of ${target}.`, () => this.host.signOut(target));
  }

  /** Sign an account out and take it off the list, which means off every gcloud configuration and setting that names it. */
  async remove(account?: string): Promise<void> {
    const target = account ?? await this.pickAccount('Remove which account?');
    if (!target) return;
    await this.reread();
    const own = this.host.profiles.filter(p => p.account === target);
    const active = own.find(p => p.isActive);
    const others = active ? this.host.profiles.filter(p => p.account && p.account !== target) : [];
    const deletable = own.some(p => others.length || !p.isActive);

    const detail = ['It is signed out on this computer and taken off this list. The Google account itself is not touched.', consequence(target)];
    if (own.length) {
      const names = own.map(p => `${p.configuration}${p.project ? ` (project ${p.project})` : ''}`).join(', ');
      detail.push(`gcloud configurations that use it: ${names}. ${deletable ? 'Keep them without an account, or delete them with all their settings.' : ''}`.trim());
    }
    if (active) {
      detail.push(others.length ? this.successor(others)
        : `"${active.configuration}" stays, without an account, because gcloud always needs one configuration.`);
    }
    const erase = 'Remove, Delete Configurations';
    const buttons = deletable ? ['Remove, Keep Configurations', erase] : ['Remove'];
    const choice = await vscode.window.showWarningMessage(`Remove ${target}?`, { modal: true, detail: detail.join('\n\n') }, ...buttons);
    if (!choice) return;

    const next = await this.pickNext(others);
    if (others.length && !next) return;
    await this.apply(`Removing ${target}…`, `Removed ${target}.`, async () => {
      await this.host.signOut(target);
      await this.host.forget(target, { erase: choice === erase ? own.map(p => p.configuration) : [], next });
    });
  }

  /** Give one profile another name. */
  async renameProfile(target?: unknown): Promise<void> {
    const p = await this.profileOf(target, 'Rename which profile?');
    if (!p) return;
    const name = await this.host.askProfileName({
      title: `Rename "${p.name}"`,
      prompt: 'Its gcloud configuration and the credentials saved for it get the new name too.',
      value: p.name,
    }, { current: p });
    if (!name) return;
    await this.apply(`Renaming "${p.name}"…`, `"${p.name}" is called "${name}" now.`, () => this.host.renameProfile(p, name));
  }

  /** Make a second profile for the same account, so that another project does not take another sign-in. */
  async copyProfile(target?: unknown): Promise<void> {
    const p = await this.profileOf(target, 'Copy which profile?');
    if (!p) return;
    const name = await this.host.askProfileName({
      title: `Copy "${p.name}"`,
      prompt: `A name for the copy.${p.account ? ' It uses the same account, so there is nothing to sign in to.' : ''}`,
      value: nameForCopy(p.configuration, this.host.profiles.flatMap(q => [q.name, q.configuration])),
    });
    if (!name) return;
    const project = p.account ? await this.host.pickProject(p, {
      placeHolder: `Which project should "${name}" use? Press Escape to ${p.project ? `keep ${p.project}` : 'choose later'}.`,
      ignoreFocusOut: true,
    }) : undefined;
    await this.apply(`Copying "${p.name}"…`, () => this.offerSwitch(`Copied "${p.name}" as "${name}".`, name),
      () => this.host.copyProfile(p, name, project === p.project ? undefined : project));
  }

  /** Delete one profile. Its account stays signed in, with its other profiles or without any. */
  async deleteProfile(target?: unknown): Promise<void> {
    await this.reread();
    const p = await this.profileOf(target, 'Delete which profile?');
    if (!p) return;
    const rest = this.host.profiles.filter(q => q.configuration !== p.configuration);
    if (!rest.length) {
      void vscode.window.showInformationMessage(`"${p.name}" is the only profile, and gcloud always needs one. You can rename it instead.`);
      return;
    }
    const usable = rest.filter(q => q.account);
    const others = !p.isActive ? [] : usable.length ? usable : rest;

    const detail = [`This deletes the gcloud configuration "${p.configuration}"${p.project ? ` (project ${p.project})` : ''} with all its settings${this.host.savedFor(p) ? ', and the application credentials saved for it' : ''}. Nothing is deleted in Google Cloud.`];
    if (p.account) detail.push(`${p.account} stays signed in.${rest.some(q => q.account === p.account) ? '' : ' This is its only profile. To sign it out as well, use Remove Account instead.'}`);
    if (others.length) detail.push(this.successor(others));
    else if (this.host.current()?.configuration === p.configuration) detail.push(`This window then uses "${rest.find(q => q.isActive)?.name}".`);
    const yes = 'Delete Profile';
    if (await vscode.window.showWarningMessage(`Delete the profile "${p.name}"?`, { modal: true, detail: detail.join('\n\n') }, yes) !== yes) return;

    const next = await this.pickNext(others);
    if (others.length && !next) return;
    await this.apply(`Deleting "${p.name}"…`, `Deleted the profile "${p.name}".`, () => this.host.deleteProfile(p, next));
  }

  /** The profile on the clicked row, the one that a keybinding names, or the one that is picked. */
  private async profileOf(target: unknown, placeHolder: string): Promise<Profile | undefined> {
    const row = (target as { profile?: Profile } | undefined)?.profile;
    if (!row) return this.host.pick(placeHolder, target);
    const now = this.host.profiles.find(p => p.configuration === row.configuration);
    if (!now) {
      void vscode.window.showWarningMessage(`The profile "${row.name}" is not there any more.`);
      void this.check({ force: true });
    }
    return now;
  }

  /** A dialog that asks to delete something must name what gcloud has now, not what it had a while ago. */
  private async reread(): Promise<void> {
    await vscode.window.withProgress({ location: { viewId: 'gcpAccountSwitcher.accounts' } }, () => this.host.refresh());
  }

  private successor(others: Profile[]): string {
    return others.length > 1 ? 'You choose the next active profile in the following step.' : `"${others[0].name}" becomes the active profile.`;
  }

  /** Who takes over from the active profile: the only other one, or the one that is picked. */
  private async pickNext(others: Profile[]): Promise<Profile | undefined> {
    if (others.length < 2) return others[0];
    const items = others.map(p => ({ label: p.name, description: p.account, detail: `project ${p.project ?? '—'}`, profile: p }));
    return (await vscode.window.showQuickPick(items, { placeHolder: 'Which profile is active from now on?' }))?.profile;
  }

  private async pickAccount(placeHolder: string, offer: (row: AccountHealth) => boolean = () => true): Promise<string | undefined> {
    if (!this.results.length) await this.check();
    const items = this.results.filter(offer).map(r => ({
      label: r.account, description: labels[this.stateOf(r)], detail: r.profiles.map(p => p.profile.name).join(', ') || undefined,
    }));
    if (!items.length) {
      void vscode.window.showInformationMessage(this.results.length ? 'No Google account is signed in.' : 'There are no Google accounts here.');
      return undefined;
    }
    return (await vscode.window.showQuickPick(items, { placeHolder }))?.label;
  }

  /** Make the change, then look again, so the list shows what is really there, whether it worked or not. */
  private async apply(title: string, done: string | (() => void), act: () => Promise<void>): Promise<void> {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, async () => {
      let failure = '';
      await this.checking; // it would take a file that disappears meanwhile for an expired sign-in
      try {
        await act();
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
      }
      await this.checking; // a check that was already running may have read the old state
      await this.check({ force: true });
      if (failure) void vscode.window.showErrorMessage(`GCP Account Switcher: ${failure}`);
      else if (typeof done === 'string') void vscode.window.showInformationMessage(done);
      else done();
    });
  }

  getChildren(row?: Row): Row[] {
    if (!row) {
      // Checked, and there is nobody: the view's welcome text in package.json then offers to add an account.
      if (this.results.length || (this.checkedAt && !this.error)) return this.results;
      return [{ account: '', label: this.error || 'No accounts checked yet', check: { state: 'unknown', detail: 'Use Check All Account Credentials to retry.' } }];
    }
    if (!('cli' in row)) return [];
    return [
      { account: row.account, label: 'Google Cloud CLI', check: row.cli },
      ...row.profiles.map(p => ({ account: row.account, label: `Applications · ${p.profile.name}`, check: p.adc, profile: p.profile })),
      ...(!row.profiles.length ? [{ account: row.account, label: 'Applications: no profile configured', check: { state: 'unknown' as const, detail: 'CLI credentials were checked. There is no configured application credential file for this account.' } }] : []),
    ];
  }

  getTreeItem(row: Row): vscode.TreeItem {
    const parent = 'cli' in row;
    const state = parent ? this.stateOf(row) : row.check.state;
    const item = new vscode.TreeItem(parent ? row.account : row.label, parent ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    item.description = labels[state];
    item.tooltip = parent ? `${row.account}\nCLI and application credentials are checked separately.` : row.check.detail;
    item.iconPath = new vscode.ThemeIcon(icons[state]);
    // The menus in package.json key off these: an account's own row signs out or goes, a profile's row can be renamed, copied or deleted.
    item.contextValue = !row.account ? 'gcpAccountMessage' : !parent ? (row.profile ? 'gcpProfile' : 'gcpCredential') : isSignedOut(row) ? 'gcpAccount.signedOut' : 'gcpAccount.signedIn';
    if (row.account && state === 'sign-in-required') item.command = { command: 'gcpAccountSwitcher.accounts.signIn', title: 'Sign in', arguments: [row] };
    return item;
  }

  dispose(): void { this.focus.dispose(); this.status.dispose(); this.changed.dispose(); }
}
