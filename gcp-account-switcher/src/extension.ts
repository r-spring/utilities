import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  activateConfiguration,
  clearAccount,
  comSpec,
  createConfiguration,
  deleteConfigurations,
  globalConfigDir,
  listConfigurations,
  listProjects,
  revokeAccount,
  setAdcQuotaProject,
  setProject,
  winCommandLine,
} from './gcloud';
import {
  Profile,
  ProfileOverride,
  configurationPath,
  defaultAdcPath,
  envFor,
  isProfileStateFile,
  moveOverride,
  resolveProfiles,
  toConfigurationName,
} from './profiles';
import { ResourcesProvider } from './resources';
import { AccountsProvider, Added, CheckOptions, Removal } from './accounts';
import { checkAdc, checkCli, sameAccount, storedAccounts } from './auth';
import { SHARED_ADC, credentialFiles, profileCredentials, sameFile } from './signout';
import { copyPrivate, profileStateFingerprint, readCredentials, saveSignIn, stateDir, watchDir, writeState } from './state';

type Mode = 'global' | 'workspace';
const WS_KEY = 'gcpAccountSwitcher.activeProfile';
/** Per-window project choices in workspace mode: profile name -> project ID. */
const WS_PROJECTS_KEY = 'gcpAccountSwitcher.projectOverrides';
/** The same, but only the choices that the account may also bill; see mayBill(). */
const WS_BILLED_KEY = 'gcpAccountSwitcher.billedProjects';
const SIGN_IN_OPEN = 'Another change to your accounts is still under way. If that is a Google sign-in, finish it or close its terminal, and try again.';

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
  /** A sign-in, a sign-out or a change to a profile is under way; one at a time, because they work on the same files. */
  private changingSignIn = false;
  /** What the watched files looked like when the profiles were last read; see refreshIfChanged(). */
  private fingerprint: string | undefined;
  private inflight: Promise<void> | undefined;
  private queued: Promise<void> | undefined;
  /** Set while a profile is being renamed, copied or deleted: what gcloud has halfway through is not worth showing. */
  private changing: Promise<void> | undefined;
  /** The last project switch, for the next one to wait for. It never rejects. */
  private projectSwitch: Promise<void> = Promise.resolve();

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
    if (this.changing) return this.changing.then(() => this.refresh());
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
      // Renamed or deleted in another window or a terminal: this window must not change accounts without a word.
      const chosen = this.mode === 'workspace' ? this.ctx.workspaceState.get<string>(WS_KEY) : undefined;
      if (chosen && !profiles.some((p) => p.name === chosen)) {
        const now = profiles.find((p) => p.isActive);
        warnings.push(`The profile "${chosen}" that this window used is gone. ${now ? `It uses "${now.name}" now.` : 'Choose another one.'}`);
      }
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

  /** This window's own project, when the account may bill it as well. */
  private quotaOverride(p: Profile): string | undefined {
    const project = this.projectOverride(p);
    return project && this.ctx.workspaceState.get<Record<string, string>>(WS_BILLED_KEY)?.[p.name] === project ? project : undefined;
  }

  /** The quota project of this window's programs: the one that pays for their calls to APIs that bill their caller. */
  private quotaProject(p: Profile): string | undefined {
    const saved = readCredentials(p.adcFile)?.quota_project_id;
    return this.quotaOverride(p) ?? (typeof saved === 'string' ? saved : undefined);
  }

  /**
   * The saved sign-in whose quota project follows a project switch. A service account key has none to change: it bills
   * its own project. In global mode the file itself changes, so it must not be one that another profile uses too.
   */
  private billingSignIn(p: Profile): string | undefined {
    return profileCredentials(p, this.mode === 'workspace' ? [p] : this.profiles, this.sharedAdc, readCredentials);
  }

  /** Push the current profile into the terminal environment and the status bar. */
  applyCurrent(): void {
    const p = this.current();
    const coll = this.ctx.environmentVariableCollection;
    coll.clear();
    if (p) {
      const env = envFor(p, { pinConfiguration: this.mode === 'workspace', project: this.projectOverride(p), quotaProject: this.quotaOverride(p) });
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
    // Changing the project in a terminal, for one, leaves the saved sign-in behind.
    const billed = this.quotaProject(p);
    const behind = billed !== p.project && this.billingSignIn(p)
      ? `\nSome APIs ${billed ? `still bill ${billed}` : 'find no project to bill'}. Choose ${p.project} again to change that.`
      : '';
    s.tooltip = p.project
      ? `Active project for ${p.account ?? p.name}: ${p.project}${behind}\nClick to switch to another project this account can see.`
      : `Profile "${p.name}" has no project set. Click to choose one.`;
    s.backgroundColor = p.project ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
    s.command = 'gcpAccountSwitcher.switchProject';
    s.show();
  }

  /**
   * Change the active profile's project — the account stays the same. Global
   * mode writes core/project on the gcloud configuration; workspace mode only
   * records the choice for this window, because the configuration is shared
   * with every other window and terminal. The bill follows the same way: in the
   * saved sign-in, which every window uses, or for this window only.
   */
  async switchProject(projectId?: string): Promise<void> {
    if (this.lastError || !this.profiles.length) await this.refresh();
    const p = this.current();
    if (!p) {
      void vscode.window.showWarningMessage('GCP Account Switcher: choose a profile first.');
      return;
    }
    const chosen = projectId ?? (await this.pickProject(p));
    if (!chosen) return;
    // One at a time, so that the configuration and the saved sign-in end up with the same project.
    const turn = this.projectSwitch.then(() => this.useProject(p, chosen));
    this.projectSwitch = turn.catch(() => undefined);
    await turn;
  }

  /** The part of a project switch that comes after the choice. */
  private async useProject(p: Profile, project: string): Promise<void> {
    const windowOnly = this.mode === 'workspace';
    const listed = () => this.profiles.find((q) => q.configuration === p.configuration);
    const signIn = this.billingSignIn(p);
    if (project === (this.projectOverride(p) ?? listed()?.project) && (!signIn || this.quotaProject(p) === project)) return;
    try {
      const [mayBill] = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `Switching to ${project}…` },
        () => Promise.all([
          signIn ? this.mayBill(project, signIn, p.configuration) : false,
          windowOnly ? undefined : setProject(this.gcloud, p.configuration, project),
        ]),
      );
      if (windowOnly) {
        await this.remember(WS_PROJECTS_KEY, p.name, project);
        await this.remember(WS_BILLED_KEY, p.name, mayBill ? project : undefined);
      } else {
        ++this.refreshSeq; // Discard refreshes started before this switch completed.
        const shared = listed();
        if (shared) shared.project = project;
        try {
          if (signIn) saveSignIn(signIn, signIn, mayBill ? project : undefined);
        } catch (e) {
          this.out.appendLine(`error: ${e instanceof Error ? e.message : String(e)}`); // the warning below says what it means
        }
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`GCP Account Switcher: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const billed = signIn ? this.quotaProject(p) : project;
    if (billed !== project) {
      const now = billed ? `Some APIs go on billing ${billed}` : 'APIs that need one will say so';
      void vscode.window.showWarningMessage(`Switched to ${project}, but it could not be set as the quota project for "${p.name}". ${now}.`);
    }
    this.out.appendLine(`project for ${p.name} -> ${project} (${this.mode})${signIn ? `, quota project ${billed ?? 'none'}` : ''}`);
    void vscode.window.setStatusBarMessage(`GCP project → ${project}`, 3000);
    this.applyCurrent();
  }

  /** Keep a project under a profile's name, for this window only; without one, forget what was kept. */
  private async remember(key: string, name: string, project?: string): Promise<void> {
    await this.ctx.workspaceState.update(key, { ...this.ctx.workspaceState.get<Record<string, string>>(key), [name]: project });
  }

  async pickProject(p: Profile, options?: vscode.QuickPickOptions): Promise<string | undefined> {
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
      ...options,
    });
    return chosen?.projectId;
  }

  /** Ask which profile, or resolve `name` (a profile label or configuration name) without asking. */
  async pick(placeHolder: string, name?: unknown, offerAdd = false): Promise<Profile | undefined> {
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
    const items: (vscode.QuickPickItem & { profile?: Profile })[] = this.profiles.map((p) => ({
      label: `$(cloud) ${p.name}${p.name === cur?.name ? '  $(check)' : ''}`,
      description: p.account ?? '',
      detail: `project ${(p.name === cur?.name ? cur.project : p.project) ?? '—'}  ·  ADC ${p.adcExists ? 'saved' : 'missing'}  ·  configuration ${p.configuration}`,
      profile: p,
    }));
    const add = { label: '$(add) Add account…', detail: 'Sign in to another Google account' };
    if (offerAdd) items.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, add);
    const chosen = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true, matchOnDetail: true });
    if (chosen === add) void vscode.commands.executeCommand('gcpAccountSwitcher.accounts.add');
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

  /** gcloud's own Application Default Credentials file, which every sign-in here rewrites. */
  private get sharedAdc(): string {
    return path.join(this.configDir, SHARED_ADC);
  }

  /**
   * Run a gcloud sign-in in a terminal of its own and wait for it to close. Nothing that this window pins for its
   * terminals reaches it, except `configuration`: that is where gcloud then records the account. True when gcloud
   * finished and wrote new application credentials.
   */
  private async login(title: string, args: string[], configuration = '', cancel?: vscode.CancellationToken): Promise<boolean> {
    const before = mtimeMs(this.sharedAdc);
    const pins = { GOOGLE_APPLICATION_CREDENTIALS: '', GOOGLE_CLOUD_QUOTA_PROJECT: '', CLOUDSDK_ACTIVE_CONFIG_NAME: configuration, CLOUDSDK_CORE_ACCOUNT: '', CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: '' };
    const names = Object.keys(pins);
    // VS Code applies this window's pins after `env`, so the shell has to take them off again.
    const shell = process.platform === 'win32'
      ? { shellPath: comSpec(), shellArgs: winCommandLine(this.gcloud, args, c => [...Object.entries(pins).map(([k, v]) => `set "${k}=${v}"`), c].join(' & ')) }
      : { shellPath: '/bin/sh', shellArgs: ['-c', `unset ${names.join(' ')}; ${configuration && `export CLOUDSDK_ACTIVE_CONFIG_NAME=${configuration}; `}exec "$0" "$@"`, this.gcloud, ...args] };
    const term = vscode.window.createTerminal({ name: `Google sign-in: ${title}`, env: Object.fromEntries(names.map(k => [k, null])), ...shell });
    const stop = cancel?.onCancellationRequested(() => term.dispose());
    const code = await new Promise<number | undefined>(resolve => {
      const sub = vscode.window.onDidCloseTerminal(t => {
        if (t !== term) return;
        sub.dispose();
        resolve(t.exitStatus?.code);
      });
      term.show();
    });
    stop?.dispose();
    const after = mtimeMs(this.sharedAdc);
    return code === 0 && after !== undefined && after !== before;
  }

  /**
   * Give profiles their own copy of gcloud's shared application credentials, with each profile's project for quota. When
   * gcloud refuses one, the shared file still names the project of the profile before it, so the copy names none.
   */
  private async copyAdc(profiles: Profile[]): Promise<void> {
    for (const p of profiles) {
      let project = p.project;
      if (project) {
        try { await setAdcQuotaProject(this.gcloud, project, p.configuration); }
        catch {
          project = undefined;
          void vscode.window.showWarningMessage(`Signed in, but the quota project for ${p.name} could not be updated.`);
        }
      }
      saveSignIn(this.sharedAdc, p.adcFile, project);
    }
  }

  /** One browser flow refreshes CLI and ADC; never change the active configuration. */
  async signIn(account: string, profiles: Profile[]): Promise<boolean> {
    if (this.changingSignIn) return false;
    if (!this.configDir) await this.refresh();
    if (!this.configDir) return false;
    this.changingSignIn = true;
    try {
      if (!await this.login(account, ['auth', 'login', account, '--force', '--no-activate', '--update-adc', '--brief'])) {
        void vscode.window.showWarningMessage(`Sign-in for ${account} did not complete. No profile credentials were replaced.`);
        return false;
      }
      const [cli, adc] = await Promise.all([checkCli(this.gcloud, account), checkAdc(this.gcloud, account, this.sharedAdc)]);
      if (cli.state !== 'valid' || adc.state !== 'valid') {
        void vscode.window.showWarningMessage(`Sign-in for ${account} could not be verified. ${cli.state !== 'valid' ? cli.detail : adc.detail} No profile credentials were replaced.`);
        return false;
      }
      // The profiles as they are now: a project may have changed while the browser was open, and one that is for this
      // window only does not belong in a file that every window uses.
      await this.copyAdc(profiles.filter(p => p.account === account).map(p => this.profiles.find(q => q.configuration === p.configuration) ?? p));
      await this.refresh();
      void vscode.window.showInformationMessage(`Verified Google sign-in for ${account}.`);
      return true;
    } catch {
      void vscode.window.showErrorMessage(`Could not finish sign-in for ${account}. Check the sign-in terminal and retry.`);
      return false;
    } finally { this.changingSignIn = false; }
  }

  /**
   * Ask for a profile's name, and return it in the form gcloud accepts. `current` is the profile that is being renamed:
   * leaving its name as it is changes nothing. `fill` is for a new account, which may take a configuration that is there
   * without one.
   */
  async askProfileName(ask: vscode.InputBoxOptions, { current, fill = false }: { current?: Profile; fill?: boolean } = {}): Promise<string | undefined> {
    const typed = await vscode.window.showInputBox({
      ...ask,
      validateInput: (value) => {
        if (value === current?.name) return undefined;
        const name = toConfigurationName(value);
        if (!name) return 'Type a name with at least one letter, such as work.';
        const others = this.profiles.filter((p) => p.configuration !== current?.configuration);
        const own = others.find((p) => p.configuration === name);
        const taken = own && (own.account || !fill) ? own : others.find((p) => p !== own && p.name === name);
        if (taken) return `"${name}" is already ${taken.account ? `the name for ${taken.account}` : 'in use'}. Choose another one.`;
        // A sign-in that a deleted profile left there may be replaced. A file that a profile uses may not, and neither may a key.
        const file = own?.adcFile ?? defaultAdcPath(this.configDir, name);
        const inUse = this.profiles.some((p) => p !== own && sameFile(p.adcFile, file));
        if (name !== current?.configuration && fs.existsSync(file) && (inUse || readCredentials(file)?.type !== 'authorized_user')) {
          return `"${name}" would replace ${path.basename(file)}, which is ${inUse ? 'in use' : 'not a sign-in that was saved here'}. Choose another name.`;
        }
        const note = own ? `"${name}" is there without an account, and gets this one.` : name !== value ? `It will be called "${name}".` : '';
        return note ? { message: note, severity: vscode.InputBoxValidationSeverity.Info } : undefined;
      },
    });
    if (!typed || typed === current?.name) return undefined;
    const name = toConfigurationName(typed);
    return name === current?.name ? undefined : name;
  }

  /**
   * Add a Google account: a named profile, signed in, with a project. The configuration comes first and gcloud signs in
   * under it, so gcloud itself records which account was chosen in the browser, and nobody types an address. When the
   * sign-in is not finished, the configuration goes again.
   */
  async addAccount(): Promise<Added | undefined> {
    if (this.lastError || !this.configDir) await this.refresh();
    if (this.lastError) throw new Error(this.lastError);
    const name = await this.askProfileName({
      title: 'Add a Google Account',
      prompt: 'A short name for it, such as work or personal. Next you sign in and choose a project.',
      placeHolder: 'work',
    }, { fill: true });
    if (!name) return undefined;
    if (this.changingSignIn) throw new Error(SIGN_IN_OPEN);
    this.changingSignIn = true;
    try {
      const nobodyYet = !this.current()?.account;
      const isNew = !this.profiles.some((p) => p.configuration === name);
      /** Put gcloud back as it was: the new configuration goes, and one that was there loses the account again. */
      const undo = async () => {
        if (isNew) await deleteConfigurations(this.gcloud, [name]);
        else await clearAccount(this.gcloud, name);
        await this.refresh();
      };
      const account = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Adding "${name}"`, cancellable: true },
        async (progress, cancel) => {
          progress.report({ message: 'opening the Google sign-in…' });
          if (isNew) await createConfiguration(this.gcloud, name);
          progress.report({ message: 'in your browser, sign in with the account you want to add.' });
          if (!cancel.isCancellationRequested) await this.login(name, ['auth', 'login', '--update-adc', '--brief'], name, cancel);
          return (await listConfigurations(this.gcloud)).find((c) => c.name === name)?.account;
        },
      );
      if (!account) {
        await undo();
        void vscode.window.showWarningMessage('No account was added, because the Google sign-in was not finished.');
        return undefined;
      }

      const twin = this.profiles.find((p) => p.configuration !== name && p.account && sameAccount(p.account, account));
      if (twin) {
        const yes = 'Add Profile';
        const choice = await vscode.window.showWarningMessage(`${account} is already here as "${twin.name}".`, {
          modal: true,
          detail: `Add "${name}" as a second profile for the same account, for example for another project?\n\nTo add a different account, cancel, start again and choose it in the browser.`,
        }, yes);
        if (choice !== yes) {
          await undo();
          return undefined;
        }
      }

      await this.refresh();
      const made = this.profiles.find((p) => p.configuration === name);
      if (!made) throw new Error(this.lastError ?? `gcloud no longer lists "${name}".`);
      // The window comes back from the browser at some point here, which must not count as "no project".
      const project = await this.pickProject(made, { placeHolder: `Which project should "${name}" use? Press Escape to choose later.`, ignoreFocusOut: true });
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Saving the sign-in for ${account}…` }, async () => {
        if (project) await setProject(this.gcloud, name, project);
        // Checked only now, right before the copy: the shared file is anyone's. When it is not this account's, the
        // profile works for gcloud, and the account check that follows says that a sign-in is still needed for code.
        const adc = await checkAdc(this.gcloud, account, this.sharedAdc);
        if (adc.state === 'valid') await this.copyAdc([{ ...made, project: project ?? made.project }]);
      });
      const managed = this.cfg.get<string[]>('managedAccounts') ?? [];
      if (managed.length && !managed.some((a) => sameAccount(a, account))) {
        await this.cfg.update('managedAccounts', [...managed, account], vscode.ConfigurationTarget.Global);
      }
      await this.refresh();
      const profile = this.profiles.find((p) => p.configuration === name) ?? made;
      if (nobodyYet) await this.switchTo(profile);
      this.out.appendLine(`added ${account} as ${name} (project ${project ?? 'none chosen'})`);
      return { account, profile, active: nobodyYet };
    } finally { this.changingSignIn = false; }
  }

  /**
   * End an account's sign-in on this computer. The gcloud sign-in goes first
   * because it is the step that can fail: Google has to be told. Only then are
   * the application credentials saved for its profiles deleted. Configurations
   * are left alone, so signing in again brings the profiles back.
   */
  async signOut(account: string): Promise<void> {
    if (this.changingSignIn) throw new Error(SIGN_IN_OPEN);
    this.changingSignIn = true;
    try {
      if (!this.configDir) await this.refresh();
      if (!this.configDir) throw new Error(this.lastError ?? 'gcloud is not available.');
      const files = credentialFiles(account, this.profiles, this.sharedAdc, readCredentials);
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
    if (next) await this.handOver(next);
    // gcloud never deletes the active configuration: with no profile to take over, it stays without an account.
    const erased = own.filter((p) => erase.includes(p.configuration) && (next || !p.isActive));
    const names = erased.map((p) => p.configuration);
    await deleteConfigurations(this.gcloud, names);
    for (const p of own) if (!erased.includes(p)) await clearAccount(this.gcloud, p.configuration);

    const managed = this.cfg.get<string[]>('managedAccounts') ?? [];
    const accounts = managed.filter((a) => !sameAccount(a, account));
    if (accounts.length < managed.length) await this.cfg.update('managedAccounts', accounts, vscode.ConfigurationTarget.Global);
    await this.saveOverrides(this.overrides.filter((o) => !names.includes(o?.configuration)));
    for (const p of erased) await this.followName(p.name);
    this.out.appendLine(`removed ${account}; ${names.length ? `deleted ${names.join(', ')}` : 'no configuration deleted'}`);
    await this.refresh();
  }

  private get overrides(): ProfileOverride[] {
    return this.cfg.get<ProfileOverride[]>('profiles') ?? [];
  }

  private async saveOverrides(overrides: ProfileOverride[]): Promise<void> {
    if (JSON.stringify(overrides) === JSON.stringify(this.overrides)) return;
    await this.cfg.update('profiles', overrides, vscode.ConfigurationTarget.Global);
  }

  /** gcloud never deletes its active configuration, so another profile takes over first. */
  private async handOver(next: Profile): Promise<void> {
    if (this.mode === 'global') await this.switchTo(next);
    else await activateConfiguration(this.gcloud, next.configuration);
  }

  /** What this window remembers under a profile's name moves to its new name, or goes with the profile. */
  private async followName(from: string, to?: string): Promise<void> {
    const state = this.ctx.workspaceState;
    if (state.get<string>(WS_KEY) === from) await state.update(WS_KEY, to);
    for (const key of [WS_PROJECTS_KEY, WS_BILLED_KEY]) {
      const project = state.get<Record<string, string>>(key)?.[from];
      await this.remember(key, from);
      if (to) await this.remember(key, to, project);
    }
  }

  /** The saved credentials that go when this profile is deleted: its own copy of a sign-in, never a key or a shared file. */
  savedFor(p: Profile): string | undefined {
    return profileCredentials(p, this.profiles, this.sharedAdc, readCredentials);
  }

  /**
   * Make the configuration `name` as a full copy of `from`, the way gcloud's own rename does it: by copying the file.
   * `complete` adds what belongs with it. When that fails, nothing is left behind.
   */
  private async duplicate(from: Profile, name: string, complete: (adcFile: string) => Promise<void>): Promise<void> {
    const source = configurationPath(this.configDir, from.configuration);
    const file = configurationPath(this.configDir, name);
    const adcFile = defaultAdcPath(this.configDir, name);
    if (!fs.existsSync(source)) throw new Error(`The profile "${from.name}" is not there any more.`);
    fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
    try {
      fs.rmSync(adcFile, { force: true }); // a deleted profile of this name may have left its sign-in there
      await complete(adcFile);
    } catch (e) {
      for (const f of [file, adcFile]) fs.rmSync(f, { force: true });
      throw e;
    }
  }

  /**
   * Run a change to the profiles, unless a sign-in or another change is under way. Every refresh waits for its end, so
   * `act` must not ask for one. The account check that always follows a change reads the profiles again.
   */
  private async change(act: () => Promise<string>): Promise<void> {
    if (this.changingSignIn) throw new Error(SIGN_IN_OPEN);
    this.changingSignIn = true;
    let done = () => {};
    this.changing = new Promise((resolve) => (done = resolve));
    ++this.refreshSeq; // what a refresh that is running now has read is about to be out of date
    try {
      this.out.appendLine(await act());
    } finally {
      this.changingSignIn = false;
      this.changing = undefined;
      done();
    }
  }

  /** The profile as it is now: a terminal, another window or an edit of the settings may have changed it since the list was read. */
  private async fresh(profile: Profile): Promise<Profile> {
    await this.refresh();
    const p = this.profiles.find((q) => q.configuration === profile.configuration);
    if (!p) throw new Error(this.lastError ?? `The profile "${profile.name}" is not there any more.`);
    return p;
  }

  /**
   * Give a profile another name, and with it its gcloud configuration, its saved credentials, its entry in the settings
   * and what this window remembers. gcloud refuses to rename the active configuration, and no other account may be
   * active meanwhile. So the new one is made first, complete, and takes over before the old one goes.
   */
  async renameProfile(profile: Profile, name: string): Promise<void> {
    const p = await this.fresh(profile);
    await this.change(async () => {
      const old = p.configuration;
      const overrides = moveOverride(this.overrides, old, name);
      const isNew = name !== old; // otherwise only its label in the settings was different
      let adcFile = p.adcFile;
      let left: string | undefined;
      if (!isNew) await this.saveOverrides(overrides);
      else {
        await this.duplicate(p, name, async (file) => {
          // A credentials file that the settings name stays where it is, and the entry has just moved along.
          if (!overrides.some((o) => o?.configuration === name)) {
            left = this.savedFor(p);
            if (left) copyPrivate(left, file);
            if (left || !fs.existsSync(adcFile)) adcFile = file;
            else overrides.push({ configuration: name, adcFile }); // a key, or another profile uses it too: it stays as well
          }
          await this.saveOverrides(overrides);
        });
        if (p.isActive) {
          await activateConfiguration(this.gcloud, name);
          writeState({ profile: name, configuration: name, updatedAt: new Date().toISOString() });
        }
      }
      await this.followName(p.name, name);
      this.profiles = this.profiles.map((q) => (q.configuration === old ? { ...q, name, configuration: name, adcFile } : q));
      this.applyCurrent();
      if (isNew) await deleteConfigurations(this.gcloud, [old]);
      if (left) fs.rmSync(left, { force: true });
      return `renamed ${p.name} to ${name}`;
    });
  }

  /** A second profile for the same account, with the same settings and sign-in; with `project`, for that project. */
  async copyProfile(profile: Profile, name: string, project?: string): Promise<void> {
    const p = await this.fresh(profile);
    await this.change(async () => {
      let counted = true;
      await this.duplicate(p, name, async (adcFile) => {
        const overrides = moveOverride(this.overrides, name);
        const signIn = profileCredentials(p, [p], this.sharedAdc, readCredentials);
        if (signIn && project) {
          counted = await this.mayBill(project, signIn, name);
          saveSignIn(signIn, adcFile, counted ? project : undefined);
        } else if (signIn) copyPrivate(signIn, adcFile);
        else if (fs.existsSync(p.adcFile)) overrides.push({ configuration: name, adcFile: p.adcFile }); // a key is used, not copied
        if (project) await setProject(this.gcloud, name, project);
        await this.saveOverrides(overrides);
      });
      if (!counted) void vscode.window.showWarningMessage(`Copied, but ${project} could not be set as the quota project for "${name}". APIs that need one will say so.`);
      return `copied ${p.name} to ${name} (project ${project ?? p.project ?? 'none'})`;
    });
  }

  /**
   * Whether the account whose sign-in is in `signIn` may use `project` as its quota project: the one that Google counts a
   * program's calls to and, for some APIs, bills. gcloud finds out while it writes the project into its own shared file,
   * which may hold anyone's sign-in. So it gets a throwaway folder in which a copy of this one is that file.
   */
  private async mayBill(project: string, signIn: string, configuration: string): Promise<boolean> {
    const dir = fs.mkdtempSync(path.join(this.configDir, 'copy-'));
    const copy = path.join(dir, SHARED_ADC);
    try {
      copyPrivate(signIn, copy);
      copyPrivate(configurationPath(this.configDir, configuration), configurationPath(dir, configuration)); // it may name a proxy
      await setAdcQuotaProject(this.gcloud, project, configuration, dir);
      return true;
    } catch {
      return false;
    } finally {
      fs.rmSync(copy, { force: true }); // the credentials first, in case something in there is still open
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* only gcloud's caches are left */ }
    }
  }

  /** Delete one profile: its gcloud configuration, and the saved sign-in that only it uses. Its account stays signed in. */
  async deleteProfile(p: Profile, next?: Profile): Promise<void> {
    await this.change(async () => {
      const saved = this.savedFor(p);
      if (next) await this.handOver(next);
      await deleteConfigurations(this.gcloud, [p.configuration]);
      if (saved) fs.rmSync(saved, { force: true });
      await this.saveOverrides(moveOverride(this.overrides, p.configuration));
      await this.followName(p.name);
      this.profiles = this.profiles.filter((q) => q.configuration !== p.configuration);
      this.applyCurrent();
      return `deleted ${p.name}${saved ? ' and its saved credentials' : ''}`;
    });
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
  projectTooltip(): string;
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
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.add', () => accounts.add()),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.check', () => accounts.check({ notify: true, force: true })),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.repair', () => accounts.repair()),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.show', () => vscode.commands.executeCommand('gcpAccountSwitcher.accounts.focus')),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.signIn', (row) => accounts.repair(accountOf(row))),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.signOut', (row) => accounts.signOut(accountOf(row))),
    vscode.commands.registerCommand('gcpAccountSwitcher.accounts.remove', (row) => accounts.remove(accountOf(row))),
    vscode.commands.registerCommand('gcpAccountSwitcher.profiles.rename', (row) => accounts.renameProfile(row)),
    vscode.commands.registerCommand('gcpAccountSwitcher.profiles.copy', (row) => accounts.copyProfile(row)),
    vscode.commands.registerCommand('gcpAccountSwitcher.profiles.delete', (row) => accounts.deleteProfile(row)),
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
      const p = await sw.pick('Switch the active Google Cloud account / profile', name, true);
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
    projectTooltip: () => String(projectStatus.tooltip ?? ''),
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
