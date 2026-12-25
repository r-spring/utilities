import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  activateConfiguration,
  clearAccount,
  comSpec,
  deleteConfigurations,
  globalConfigDir,
  listConfigurations,
  listProjects,
  revokeAccount,
  setAdcQuotaProject,
  setProject,
  winCommandLine,
} from './gcloud';
import { Profile, ProfileOverride, envFor, isProfileStateFile, resolveProfiles } from './profiles';
import { ResourcesProvider } from './resources';
import { AccountsProvider, CheckOptions, Removal } from './accounts';
import { checkAdc, checkCli, sameAccount, storedAccounts } from './auth';
import { SHARED_ADC, credentialFiles } from './signout';
import { copyPrivate, profileStateFingerprint, readCredentials, stateDir, watchDir, writeState } from './state';

type Mode = 'global' | 'workspace';
const WS_KEY = 'gcpAccountSwitcher.activeProfile';
/** Per-window project choices in workspace mode: profile name -> project ID. */
const WS_PROJECTS_KEY = 'gcpAccountSwitcher.projectOverrides';

function mtimeMs(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

class Switcher implements vscode.Disposable {
  profiles: Profile[] = [];
  configDir = '';
  lastError: string | undefined;
  private readonly _onDidChangeProfile = new vscode.EventEmitter<void>();
  /** Fires after every apply: a switch, a refresh, or another window's switch. */
  readonly onDidChangeProfile = this._onDidChangeProfile.event;
  private watchedDir: string | undefined;
  private configWatchers: { dispose(): void }[] = [];
  private readonly shownWarnings = new Set<string>();
  private refreshSeq = 0;
  /** A sign-in or a sign-out is under way; one at a time. */
  private changingSignIn = false;
  /** What the watched files looked like when the profiles were last read; see refreshIfChanged(). */
  private fingerprint: string | undefined;
  private inflight: Promise<void> | undefined;
  private queued: Promise<void> | undefined;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly status: vscode.StatusBarItem,
    private readonly projectStatus: vscode.StatusBarItem,
    private readonly out: vscode.OutputChannel,
  ) {}

  private get cfg(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('gcpAccountSwitcher');
  }
  get gcloud(): string {
    return this.cfg.get<string>('gcloudPath')?.trim() || 'gcloud';
  }
  get mode(): Mode {
    return this.cfg.get<Mode>('mode') === 'workspace' ? 'workspace' : 'global';
  }

  /**
   * Re-read gcloud's configurations and the settings overrides, then re-apply.
   *
   * Watchers, settings changes and commands all call this, often together.
   * One run at a time: callers arriving mid-run share a single follow-up run,
   * so their changes are still seen without spawning a gcloud per caller.
   */
  refresh(): Promise<void> {
    if (!this.inflight) {
      this.inflight = this.runRefresh().finally(() => (this.inflight = undefined));
      return this.inflight;
    }
    if (!this.queued) {
      this.queued = this.inflight
        .catch(() => undefined)
        .then(() => {
          this.queued = undefined;
          return this.refresh();
        });
    }
    return this.queued;
  }

  /**
   * Watcher entry point. A directory watch fires for far more than real edits:
   * on Windows merely reading a file updates its access time and fires the
   * watch, and gcloud reads every configuration file on every call. Without
   * this gate each window's refresh tripped every other window's watch, and
   * one gcloud call anywhere on the machine fanned out into dozens.
   */
  refreshIfChanged(): void {
    if (this.configDir && this.fingerprint !== undefined && profileStateFingerprint(this.configDir) === this.fingerprint) return;
    void this.refresh();
  }

  /** The gcloud binary changed, so its configuration directory may differ. */
  forgetConfigDir(): void {
    this.configDir = '';
    this.fingerprint = undefined;
  }

  private async runRefresh(): Promise<void> {
    const seq = ++this.refreshSeq;
    try {
      // The directory never moves while gcloud stays the same: ask once, not on every refresh.
      const dir = this.configDir || (await globalConfigDir(this.gcloud));
      // Snapshot before gcloud reads, so a change racing with this refresh still looks new to the next watcher event.
      const seen = profileStateFingerprint(dir);
      const configs = await listConfigurations(this.gcloud);
      if (seq !== this.refreshSeq) return;
      this.configDir = dir;
      this.fingerprint = seen;
      const overrides = this.cfg.get<ProfileOverride[]>('profiles') ?? [];
      const { profiles, warnings } = resolveProfiles(configs, overrides, dir, os.homedir(), (p) => fs.existsSync(p));
      this.profiles = profiles;
      this.lastError = undefined;
      // Each distinct warning is reported once per window, not on every refresh.
      const fresh = warnings.filter((w) => !this.shownWarnings.has(w));
      for (const w of fresh) {
        this.shownWarnings.add(w);
        this.out.appendLine(`warning: ${w}`);
      }
      if (fresh.length) {
        const more = fresh.length > 1 ? ` (+${fresh.length - 1} more in the Output panel)` : '';
        void vscode.window.showWarningMessage(`GCP Account Switcher: ${fresh[0]}${more}`);
      }
      this.watchConfigDir(dir);
    } catch (e) {
      if (seq !== this.refreshSeq) return;
      this.lastError = e instanceof Error ? e.message : String(e);
      this.out.appendLine(`error: ${this.lastError}`);
      this.profiles = [];
      this.fingerprint = undefined; // state unknown: the next watcher event must retry
    }
    this.applyCurrent();
  }

  /** Which profile is active right now, by this window's rules. */
  current(): Profile | undefined {
    if (this.mode === 'global') return this.profiles.find((p) => p.isActive);
    const name = this.ctx.workspaceState.get<string>(WS_KEY);
    // A window that has never chosen follows gcloud's own active configuration.
    const p = (name ? this.profiles.find((q) => q.name === name) : undefined) ?? this.profiles.find((q) => q.isActive);
    const project = p && this.projectOverride(p);
    return p && project ? { ...p, project } : p;
  }

  private projectOverride(p: Profile): string | undefined {
    if (this.mode !== 'workspace') return undefined;
    return this.ctx.workspaceState.get<Record<string, string>>(WS_PROJECTS_KEY)?.[p.name];
  }

  /** Push the current profile into the terminal environment and the status bar. */
  applyCurrent(): void {
    const p = this.current();
    const coll = this.ctx.environmentVariableCollection;
    coll.clear();
    if (p) {
      const env = envFor(p, { pinConfiguration: this.mode === 'workspace', project: this.projectOverride(p) });
      for (const [k, v] of Object.entries(env)) coll.replace(k, v);
      coll.description = `GCP profile "${p.name}"${p.account ? ` (${p.account})` : ''}`;
    }
    this.render(p);
    this._onDidChangeProfile.fire();
  }

  private render(p: Profile | undefined): void {
    const s = this.status;
    if (this.lastError) {
      s.text = '$(cloud) gcloud?';
      s.tooltip = `GCP Account Switcher could not talk to gcloud:\n${this.lastError}`;
      s.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      s.command = 'gcpAccountSwitcher.showStatus';
    } else if (!p) {
      s.text = '$(cloud) no GCP profile';
      s.tooltip = 'No active gcloud configuration. Click to choose one.';
      s.backgroundColor = undefined;
      s.command = 'gcpAccountSwitcher.switch';
    } else {
      s.text = `$(cloud) ${p.name}${p.adcExists ? '' : ' $(warning)'}`;
      const md = new vscode.MarkdownString();
      md.appendMarkdown(`**GCP profile: ${p.name}**\n\n`);
      md.appendMarkdown(`- account: \`${p.account ?? '—'}\`\n`);
      md.appendMarkdown(`- project: \`${p.project ?? '—'}\`\n`);
      md.appendMarkdown(`- gcloud configuration: \`${p.configuration}\`\n`);
      md.appendMarkdown(
        p.adcExists
          ? `- library credentials (ADC): saved, \`${p.adcFile}\`\n`
          : `- library credentials (ADC): **not saved** — Python/Terraform will fail with a missing-file error until you run *GCP: Save Application Default Credentials* once.\n`,
      );
      md.appendMarkdown(`- mode: ${this.mode === 'global' ? 'whole machine' : 'this window only'}\n\n`);
      md.appendMarkdown('Click to switch. Terminals opened before a switch keep the old account until relaunched.');
      s.tooltip = md;
      s.backgroundColor = p.adcExists ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
      s.command = 'gcpAccountSwitcher.switch';
    }
    s.show();
    this.renderProject(p);
  }

  private renderProject(p: Profile | undefined): void {
    const s = this.projectStatus;
    if (this.lastError || !p) {
      s.hide();
      return;
    }
    s.text = p.project ? `$(project) ${p.project}` : '$(project) no project';
    s.tooltip = p.project
      ? `Active project for ${p.account ?? p.name}: ${p.project}\nClick to switch to another project this account can see.`
      : `Profile "${p.name}" has no project set. Click to choose one.`;
    s.backgroundColor = p.project ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
    s.command = 'gcpAccountSwitcher.switchProject';
    s.show();
  }

  /**
   * Change the active profile's project — the account stays the same. Global
   * mode writes core/project on the gcloud configuration; workspace mode only
   * records the choice for this window, because the configuration is shared
   * with every other window and terminal.
   */
  async switchProject(projectId?: string): Promise<void> {
    if (this.lastError || !this.profiles.length) await this.refresh();
    const p = this.current();
    if (!p) {
      void vscode.window.showWarningMessage('GCP Account Switcher: choose a profile first.');
      return;
    }
    const chosen = projectId ?? (await this.pickProject(p));
    if (!chosen || chosen === p.project) return;
    if (this.mode === 'workspace') {
      const overrides = { ...this.ctx.workspaceState.get<Record<string, string>>(WS_PROJECTS_KEY) };
      overrides[p.name] = chosen;
      await this.ctx.workspaceState.update(WS_PROJECTS_KEY, overrides);
    } else {
      try {
        await setProject(this.gcloud, p.configuration, chosen);
      } catch (e) {
        void vscode.window.showErrorMessage(`GCP Account Switcher: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      const shared = this.profiles.find((q) => q.configuration === p.configuration);
      if (shared) shared.project = chosen;
    }
    this.out.appendLine(`project for ${p.name} -> ${chosen} (${this.mode})`);
    void vscode.window.setStatusBarMessage(`GCP project → ${chosen}`, 3000);
    this.applyCurrent();
  }

  private async pickProject(p: Profile): Promise<string | undefined> {
    let projects;
    try {
      projects = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Listing projects visible to ${p.account ?? p.name}…` },
        () => listProjects(this.gcloud, p.configuration),
      );
    } catch (e) {
      void vscode.window.showErrorMessage(`GCP Account Switcher: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
    if (!projects.length) {
      void vscode.window.showWarningMessage(`${p.account ?? p.name} cannot see any projects.`);
      return undefined;
    }
    const items = projects.map((pr) => ({
      label: `$(project) ${pr.projectId}${pr.projectId === p.project ? '  $(check)' : ''}`,
      description: pr.name !== pr.projectId ? pr.name : undefined,
      projectId: pr.projectId,
    }));
    const chosen = await vscode.window.showQuickPick(items, {
      placeHolder: `Active project for ${p.account ?? p.name}`,
      matchOnDescription: true,
    });
    return chosen?.projectId;
  }

  /** Ask which profile, or resolve `name` (a profile label or configuration name) without asking. */
  async pick(placeHolder: string, name?: unknown): Promise<Profile | undefined> {
    if (this.lastError || !this.profiles.length) {
      await this.refresh();
      if (this.lastError) {
        void vscode.window.showErrorMessage(`GCP Account Switcher: ${this.lastError}`);
        return undefined;
      }
    }
    if (typeof name === 'string') {
      const found = this.profiles.find((p) => p.name === name) ?? this.profiles.find((p) => p.configuration === name);
      if (!found) void vscode.window.showErrorMessage(`GCP Account Switcher: no profile named "${name}".`);
      return found;
    }
    const cur = this.current();
    const items = this.profiles.map((p) => ({
      label: `$(cloud) ${p.name}${p.name === cur?.name ? '  $(check)' : ''}`,
      description: p.account ?? '',
      detail: `project ${(p.name === cur?.name ? cur.project : p.project) ?? '—'}  ·  ADC ${p.adcExists ? 'saved' : 'missing'}  ·  configuration ${p.configuration}`,
      profile: p,
    }));
    const chosen = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true, matchOnDetail: true });
    return chosen?.profile;
  }

  async switchTo(p: Profile): Promise<void> {
    if (this.mode === 'global') {
      await activateConfiguration(this.gcloud, p.configuration);
      ++this.refreshSeq; // Discard refreshes started before this switch completed.
      for (const q of this.profiles) q.isActive = q.configuration === p.configuration;
      writeState({ profile: p.name, configuration: p.configuration, updatedAt: new Date().toISOString() });
    } else {
      await this.ctx.workspaceState.update(WS_KEY, p.name);
    }
    this.applyCurrent();
    this.out.appendLine(`switched to ${p.name} (${p.account ?? 'unknown account'}, ${this.mode})`);
    void vscode.window.setStatusBarMessage(`GCP → ${p.name}`, 3000);
    if (!p.adcExists) {
      // Not awaited: the switch is complete; the offer stays up without holding the command open.
      const save = 'Save ADC now';
      void vscode.window
        .showWarningMessage(
          `"${p.name}" has no saved library credentials yet, so Python/Terraform will fail until they are saved. Save them with a browser sign-in. Google may require another sign-in when credentials expire.`,
          save,
        )
        .then((choice) => {
          if (choice === save) void this.loginAdc(this.current() ?? p);
        });
    }
  }

  async loginAdc(p: Profile): Promise<void> {
    if (!p.account) {
      void vscode.window.showWarningMessage('This profile has no Google account. Choose a configured profile first.');
      return;
    }
    await this.signIn(p.account, [p]);
  }

  /** One browser flow refreshes CLI and ADC; never change the active configuration. */
  async signIn(account: string, profiles: Profile[]): Promise<boolean> {
    if (this.changingSignIn) return false;
    if (!this.configDir) await this.refresh();
    if (!this.configDir) return false;
    this.changingSignIn = true;
    try {
      const src = path.join(this.configDir, SHARED_ADC);
      const before = mtimeMs(src);
      const login = ['auth', 'login', account, '--force', '--no-activate', '--update-adc', '--brief'];
      const shell = process.platform === 'win32'
        ? { shellPath: comSpec(), shellArgs: winCommandLine(this.gcloud, login, c =>
            `set "GOOGLE_APPLICATION_CREDENTIALS=" & set "CLOUDSDK_ACTIVE_CONFIG_NAME=" & set "CLOUDSDK_CORE_ACCOUNT=" & set "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=" & ${c}`) }
        : { shellPath: '/bin/sh', shellArgs: ['-c', 'unset GOOGLE_APPLICATION_CREDENTIALS CLOUDSDK_ACTIVE_CONFIG_NAME CLOUDSDK_CORE_ACCOUNT CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE; exec "$0" "$@"', this.gcloud, ...login] };
      const term = vscode.window.createTerminal({
        name: `Google sign-in: ${account}`,
        env: { GOOGLE_APPLICATION_CREDENTIALS: null, CLOUDSDK_ACTIVE_CONFIG_NAME: null,
          CLOUDSDK_CORE_ACCOUNT: null, CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: null },
        ...shell,
      });
      const code = await new Promise<number | undefined>(resolve => {
        const sub = vscode.window.onDidCloseTerminal(t => {
          if (t !== term) return;
          sub.dispose();
          resolve(t.exitStatus?.code);
        });
        term.show();
      });
      if (code !== 0 || mtimeMs(src) === undefined || mtimeMs(src) === before) {
        void vscode.window.showWarningMessage(`Sign-in for ${account} did not complete. No profile credentials were replaced.`);
        return false;
      }
      const [cli, adc] = await Promise.all([checkCli(this.gcloud, account), checkAdc(this.gcloud, account, src)]);
      if (cli.state !== 'valid' || adc.state !== 'valid') {
        void vscode.window.showWarningMessage(`Sign-in for ${account} could not be verified. ${cli.state !== 'valid' ? cli.detail : adc.detail} No profile credentials were replaced.`);
        return false;
      }
      for (const p of profiles) {
        if (p.account !== account) continue;
        if (p.project) {
          try { await setAdcQuotaProject(this.gcloud, p.project, p.configuration); }
          catch { void vscode.window.showWarningMessage(`Signed in, but the quota project for ${p.name} could not be updated.`); }
        }
        copyPrivate(src, p.adcFile);
      }
      await this.refresh();
      void vscode.window.showInformationMessage(`Verified Google sign-in for ${account}.`);
      return true;
    } catch {
      void vscode.window.showErrorMessage(`Could not finish sign-in for ${account}. Check the sign-in terminal and retry.`);
      return false;
    } finally { this.changingSignIn = false; }
  }

  /**
   * End an account's sign-in on this computer. The gcloud sign-in goes first
   * because it is the step that can fail: Google has to be told. Only then are
   * the application credentials saved for its profiles deleted. Configurations
   * are left alone, so signing in again brings the profiles back.
   */
  async signOut(account: string): Promise<void> {
    if (this.changingSignIn) throw new Error('Another Google sign-in is still open. Finish it, or close its terminal, and try again.');
    this.changingSignIn = true;
    try {
      if (!this.configDir) await this.refresh();
      if (!this.configDir) throw new Error(this.lastError ?? 'gcloud is not available.');
      const files = credentialFiles(account, this.profiles, path.join(this.configDir, SHARED_ADC), readCredentials);
      const stored = (await storedAccounts(this.gcloud)).find((a) => sameAccount(a, account));
      if (stored) await revokeAccount(this.gcloud, stored);
      for (const f of files) fs.rmSync(f, { force: true });
      this.out.appendLine(`signed out of ${account}; deleted ${files.length} saved credential file(s)`);
    } finally { this.changingSignIn = false; }
    await this.refresh();
  }

  /** Take a signed-out account off every gcloud configuration and setting that names it, so nothing lists it again. */
  async forget(account: string, { erase, next }: Removal): Promise<void> {
    const own = this.profiles.filter((p) => p.account === account);
    if (next) {
      if (this.mode === 'global') await this.switchTo(next);
      else await activateConfiguration(this.gcloud, next.configuration);
    }
    // gcloud never deletes the active configuration: with no profile to take over, it stays without an account.
    const erased = own.filter((p) => erase.includes(p.configuration) && (next || !p.isActive));
    const names = erased.map((p) => p.configuration);
    await deleteConfigurations(this.gcloud, names);
    for (const p of own) if (!erased.includes(p)) await clearAccount(this.gcloud, p.configuration);

    const managed = this.cfg.get<string[]>('managedAccounts') ?? [];
    const accounts = managed.filter((a) => !sameAccount(a, account));
    if (accounts.length < managed.length) await this.cfg.update('managedAccounts', accounts, vscode.ConfigurationTarget.Global);
    const overrides = this.cfg.get<ProfileOverride[]>('profiles') ?? [];
    const left = overrides.filter((o) => !names.includes(o?.configuration));
    if (left.length < overrides.length) await this.cfg.update('profiles', left, vscode.ConfigurationTarget.Global);
    this.out.appendLine(`removed ${account}; ${names.length ? `deleted ${names.join(', ')}` : 'no configuration deleted'}`);
    await this.refresh();
  }

  /**
   * Notice configuration changes made outside the editor. gcloud rewrites its
   * token caches in this directory on every call, so only the files that
   * define profiles count, and even for those a watch event is checked
   * against the fingerprint before anything is re-read; configurations/ gets
   * its own watch because a directory watch does not see edits inside
   * subdirectories.
   */
  private watchConfigDir(dir: string): void {
    if (this.watchedDir === dir) return;
    this.watchedDir = dir;
    for (const w of this.configWatchers) w.dispose();
    const changed = () => this.refreshIfChanged();
    this.configWatchers = [watchDir(dir, changed, 500, isProfileStateFile), watchDir(path.join(dir, 'configurations'), changed, 500)];
  }

  dispose(): void {
    for (const w of this.configWatchers) w.dispose();
    this._onDidChangeProfile.dispose();
  }
}

/** Read-only view of the extension's state, returned from activate() for the integration tests. */
export interface Api {
  current(): Profile | undefined;
  lastError(): string | undefined;
  terminalEnv(): Record<string, string>;
  accountHealth(): import('./accounts').AccountHealth[];
  /** What startup and window focus do; tests use it to show that a fresh shared result spares gcloud. */
  checkAccounts(opts?: CheckOptions): Promise<void>;
}

export async function activate(ctx: vscode.ExtensionContext): Promise<Api> {
  const out = vscode.window.createOutputChannel('GCP Account Switcher');
  const status = vscode.window.createStatusBarItem('gcpAccountSwitcher.status', vscode.StatusBarAlignment.Left, 100);
  status.name = 'GCP Account Switcher: profile';
  const projectStatus = vscode.window.createStatusBarItem('gcpAccountSwitcher.project', vscode.StatusBarAlignment.Left, 99);
  projectStatus.name = 'GCP Account Switcher: project';
  const sw = new Switcher(ctx, status, projectStatus, out);
  ctx.subscriptions.push(out, status, projectStatus, sw);
  const accounts = new AccountsProvider(sw);
  const accountView = vscode.window.createTreeView('gcpAccountSwitcher.accounts', { treeDataProvider: accounts });
  /** Commands get the clicked row, an account address (keybindings), or nothing (the Command Palette). */
  const accountOf = (row?: { account?: string } | string) => (typeof row === 'string' ? row : row?.account) || undefined;
  ctx.subscriptions.push(accounts, accountView,
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.check', () => accounts.check({ notify: true, force: true })),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.repair', () => accounts.repair()),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.show', () => vscode.commands.executeCommand('gcpAccountSwitcher.accounts.focus')),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.signIn', (row) => accounts.repair(accountOf(row))),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.signOut', (row) => accounts.signOut(accountOf(row))),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.remove', (row) => accounts.remove(accountOf(row))),
  );

  const resources = new ResourcesProvider(
    { gcloud: () => sw.gcloud, current: () => sw.current(), onDidChangeProfile: sw.onDidChangeProfile },
    out,
  );
  const view = vscode.window.createTreeView('gcpAccountSwitcher.resources', { treeDataProvider: resources, showCollapseAll: true });
  ctx.subscriptions.push(
    resources,
    view,
    vscode.commands.registerCommand('gcpAccountSwitcher.switchProject', (projectId?: unknown) =>
      sw.switchProject(typeof projectId === 'string' ? projectId : undefined),
    ),
    vscode.commands.registerCommand('gcpAccountSwitcher.resources.refresh', () => resources.refresh()),
    vscode.commands.registerCommand('gcpAccountSwitcher.resources.enableAssetApi', () => resources.enableAssetApi()),
    vscode.commands.registerCommand('gcpAccountSwitcher.resources.open', (n) => resources.open(n)),
    vscode.commands.registerCommand('gcpAccountSwitcher.resources.copyName', (n) => resources.copyName(n)),
  );

  ctx.subscriptions.push(
    // Commands take an optional profile name / project ID so keybindings (and tests) can skip the picker.
    vscode.commands.registerCommand('gcpAccountSwitcher.switch', async (name?: unknown) => {
      const p = await sw.pick('Switch the active Google Cloud account / profile', name);
      if (!p) return;
      try {
        await sw.switchTo(p);
      } catch (e) {
        void vscode.window.showErrorMessage(`GCP Account Switcher: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
    vscode.commands.registerCommand('gcpAccountSwitcher.refresh', () => sw.refresh()),
    vscode.commands.registerCommand('gcpAccountSwitcher.loginAdc', async (name?: unknown) => {
      const p = await sw.pick('Save library credentials (ADC) for which profile?', name);
      if (p) await sw.loginAdc(p.name === sw.current()?.name ? sw.current() ?? p : p);
    }),
    vscode.commands.registerCommand('gcpAccountSwitcher.showStatus', () => {
      if (sw.lastError) {
        void vscode.window.showErrorMessage(`GCP Account Switcher: ${sw.lastError}`, 'Open Settings').then((c) => {
          if (c) void vscode.commands.executeCommand('workbench.action.openSettings', 'gcpAccountSwitcher');
        });
        return;
      }
      const p = sw.current();
      void vscode.window.showInformationMessage(
        p
          ? `GCP profile "${p.name}": ${p.account ?? '—'} · project ${p.project ?? '—'} · ADC ${p.adcExists ? 'saved' : 'missing'}`
          : 'No active GCP profile.',
      );
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('gcpAccountSwitcher.gcloudPath')) sw.forgetConfigDir();
      if (e.affectsConfiguration('gcpAccountSwitcher')) void sw.refresh();
    }),
  );

  // Global mode: another window switched → pick it up. It also rewrote active_config, so the fingerprint gate lets this through.
  // The same directory holds the shared account check, so a sign-out in one window shows in all of them.
  ctx.subscriptions.push(watchDir(stateDir(), () => {
    sw.refreshIfChanged();
    accounts.adoptNewer();
  }));

  status.text = '$(cloud) …';
  status.show();
  await sw.refresh();
  void accounts.check();

  return {
    accountHealth: () => accounts.results,
    checkAccounts: (opts) => accounts.check(opts),
    current: () => sw.current(),
    lastError: () => sw.lastError,
    terminalEnv: () => {
      const env: Record<string, string> = {};
      ctx.environmentVariableCollection.forEach((k, m) => (env[k] = m.value));
      return env;
    },
  };
}

export function deactivate(): void {
  /* subscriptions are disposed by VS Code */
}
