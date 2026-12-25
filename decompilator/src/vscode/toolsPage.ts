import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import type { ToolchainManager } from '../core/toolchain/manager.js';
import { forgetJavaInfo } from '../core/toolchain/runtimes.js';
import { PACKS, RUNTIMES, canInstall, defaultChoice, describeTools, planInstall, quickChoice, runInstalls, type Jobs, type PlanItem, type SetupTool } from '../core/toolchain/setup.js';
import { pageView, resultText } from '../core/toolchain/setupView.js';
import { toolRows } from '../core/toolchain/status.js';
import type { Toolbox } from '../core/toolchain/toolbox.js';
import { errorMessage, type Logger } from '../core/types.js';
import { formatBytes } from '../core/util/bytes.js';
import { readConfig } from './config.js';
import { clearTools } from './tools.js';

export const TOOLS_PAGE = 'decompilator.tools';

export interface ToolsPageDeps {
  toolbox: Toolbox;
  manager: ToolchainManager;
  logger: Logger;
  /** Holds tools.html, tools.css, tools.js and icon.png. */
  media: vscode.Uri;
  /** Lets these tools run without the question before each run. */
  allowTools: (ids: readonly string[]) => Promise<void>;
}

/**
 * "Decompilator Tools" (the command Manage Tools): one page to see, choose, install and
 * remove the tools. Every choice is kept and decided here; the page draws what
 * setupView.ts makes of it and reports clicks. Installing goes on when the tab is closed.
 */
export class ToolsPage implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private tools: SetupTool[] | undefined;
  private chosen = new Set<string>();
  /** Downloads a file waits for: their tools are ticked at the next look. */
  private wanted: readonly string[] | undefined;
  private waitingFile: { name: string; downloads: readonly string[]; run: () => Promise<unknown> } | undefined;
  private jobs: Jobs = new Map();
  private plan: readonly PlanItem[] = [];
  private installing: AbortController | undefined;
  private allowRunning = true;
  private looks = 0;
  private drawn = false;
  private waiting: (() => void)[] = [];
  private lastShown = 0;
  private showTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ToolsPageDeps) {}

  dispose(): void {
    this.installing?.abort();
    clearTimeout(this.showTimer);
    this.panel?.dispose();
  }

  /**
   * Shows the page, with the tools for these downloads ticked when a file waits for them.
   * Resolves true once the page shows the tools, false when it does not within 30 seconds.
   */
  async open(downloads?: readonly string[]): Promise<boolean> {
    if (downloads) this.wanted = downloads;
    if (this.panel) this.panel.reveal();
    else await this.create();
    void this.look().catch((err: unknown) => this.fail(err));
    if (this.drawn) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 30_000);
      this.waiting.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Offers to go on with a file once the tools it waited for are there. */
  offer(name: string, downloads: readonly string[], run: () => Promise<unknown>): void {
    this.waitingFile = { name, downloads, run };
    this.show();
  }

  /** Something changed elsewhere (a setting, Clear Downloaded Tools). */
  refresh(): void {
    if (this.panel) void this.look().catch((err: unknown) => this.fail(err));
  }

  private async create(): Promise<void> {
    const { media } = this.deps;
    const panel = vscode.window.createWebviewPanel(TOOLS_PAGE, 'Decompilator Tools', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media] });
    this.panel = panel;
    this.drawn = false;
    panel.iconPath = vscode.Uri.joinPath(media, 'icon.png');
    panel.webview.onDidReceiveMessage((m: unknown) => void this.onMessage(m).catch((err: unknown) => this.fail(err)));
    // A hidden page is thrown away by VS Code and drawn again when it is shown.
    panel.onDidChangeViewState(() => {
      if (!panel.visible) this.drawn = false;
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.drawn = false;
      this.waitingFile = undefined;
      if (!this.installing) this.forget();
    });
    const html = await fs.readFile(vscode.Uri.joinPath(media, 'tools.html').fsPath, 'utf8');
    panel.webview.html = html
      .replaceAll('{{media}}', panel.webview.asWebviewUri(media).toString())
      .replaceAll('{{source}}', panel.webview.cspSource)
      .replaceAll('{{nonce}}', randomBytes(16).toString('hex'));
  }

  /** The next time the page opens, it starts from what is on this computer then. */
  private forget(): void {
    this.tools = undefined;
    this.chosen = new Set();
    this.jobs = new Map();
    this.looks++;
  }

  /** Looks at which tools this computer has, and shows it. */
  private async look(): Promise<void> {
    const turn = ++this.looks;
    forgetJavaInfo();
    const rows = await toolRows(this.deps.toolbox);
    if (turn !== this.looks) return;
    const tools = describeTools(rows, this.deps.manager);
    const { wanted } = this;
    if (wanted) {
      this.chosen = new Set(tools.filter((t) => t.id !== undefined && wanted.includes(t.id) && canInstall(t) && !RUNTIMES.includes(t.key)).map((t) => t.key));
      this.wanted = undefined;
    } else if (!this.tools) {
      this.chosen = defaultChoice(tools);
    } else {
      this.chosen = new Set(tools.filter((t) => this.chosen.has(t.key) && canInstall(t)).map((t) => t.key));
    }
    this.tools = tools;
    this.show();
  }

  private show(): void {
    clearTimeout(this.showTimer);
    this.showTimer = undefined;
    this.lastShown = Date.now();
    if (!this.panel) return;
    const settings = vscode.workspace.getConfiguration();
    const own = (this.tools ?? []).flatMap((t) => (t.setting && settings.get<string>(t.setting, '').trim() !== '' ? [t.setting] : []));
    const file = this.waitingFile;
    const there = (id: string): boolean => this.tools?.some((t) => t.id === id && (t.state === 'yours' || t.state === 'installed')) ?? false;
    const view = pageView({
      tools: this.tools,
      chosen: this.chosen,
      jobs: this.jobs,
      plan: this.plan,
      busy: this.installing !== undefined,
      ownSettings: new Set(own),
      allowRunning: this.allowRunning,
      autoDownload: readConfig().autoDownload,
      folder: this.deps.manager.root,
      waitingFile: file && { name: file.name, ready: file.downloads.every(there) },
    });
    void this.panel.webview.postMessage({ type: 'view', view });
  }

  /** Progress comes many times a second; the page needs a few. */
  private showSoon(): void {
    if (this.showTimer) return;
    this.showTimer = setTimeout(() => this.show(), Math.max(0, 200 - (Date.now() - this.lastShown)));
  }

  private async onMessage(message: unknown): Promise<void> {
    if (typeof message !== 'object' || message === null) return;
    const { type, key } = message as { type?: unknown; key?: unknown };
    const tool = this.tools?.find((t) => t.key === key);
    switch (type) {
      case 'ready':
        return this.show();
      case 'drawn':
        this.drawn = true;
        for (const done of this.waiting.splice(0)) done();
        return;
      case 'tick':
        if (tool && canInstall(tool)) this.choose([tool.key], !this.chosen.has(tool.key));
        return;
      case 'pack': {
        const keys = PACKS.find((p) => p.id === key)?.tools ?? [];
        const open = (this.tools ?? []).filter((t) => keys.includes(t.key) && canInstall(t)).map((t) => t.key);
        return this.choose(open, !open.every((k) => this.chosen.has(k)));
      }
      case 'quick':
        if (this.tools && !this.installing && (key === 'recommended' || key === 'everything' || key === 'nothing')) {
          this.chosen = quickChoice(this.tools, key);
          this.keepProblems();
          this.show();
        }
        return;
      case 'install':
        return this.install();
      case 'cancel':
        this.installing?.abort();
        return;
      case 'allow':
        this.allowRunning = !this.allowRunning;
        return this.show();
      case 'auto':
        await vscode.workspace.getConfiguration('decompilator').update('toolchain.autoDownload', key === 'on', vscode.ConfigurationTarget.Global);
        return this.show();
      case 'show':
        if (tool?.path) await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(tool.path));
        return;
      case 'showFolder':
        await fs.mkdir(this.deps.manager.root, { recursive: true });
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(this.deps.manager.root));
        return;
      case 'own':
        return this.useOwn(tool);
      case 'forgetOwn':
        if (tool?.setting) await vscode.workspace.getConfiguration().update(tool.setting, undefined, vscode.ConfigurationTarget.Global);
        return this.look();
      case 'remove':
        return this.remove(tool);
      case 'removeAll':
        if (!this.installing && (await clearTools(this.deps.manager))) await this.look();
        return;
      case 'resume': {
        const run = this.waitingFile?.run;
        this.waitingFile = undefined;
        this.show();
        await run?.();
        return;
      }
    }
  }

  private choose(keys: readonly string[], on: boolean): void {
    if (this.installing) return this.show();
    for (const k of keys) {
      if (on) this.chosen.add(k);
      else this.chosen.delete(k);
    }
    this.keepProblems();
    this.show();
  }

  /** A new choice clears the last result, but not what went wrong. */
  private keepProblems(): void {
    this.jobs = new Map([...this.jobs].filter(([, job]) => job.state === 'failed'));
  }

  private async install(): Promise<void> {
    if (this.installing || !this.tools) return;
    const plan = planInstall(this.tools, this.chosen);
    if (plan.length === 0) return;
    const { manager, logger } = this.deps;
    const stop = new AbortController();
    this.installing = stop;
    this.plan = plan;
    this.jobs = new Map();
    this.show();
    logger.info(`installing ${plan.map((p) => p.name).join(', ')}`);
    try {
      this.jobs = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Decompilator' }, (progress) =>
        runInstalls(plan, (id, opts) => manager.install(id, opts), {
          signal: stop.signal,
          onChange: (jobs) => {
            this.jobs = jobs;
            const done = [...jobs.values()].filter((j) => j.state === 'done').length;
            progress.report({ message: `installing tools (${done} of ${plan.length})` });
            this.showSoon();
          },
        }),
      );
    } finally {
      this.installing = undefined;
    }
    for (const p of plan) {
      const job = this.jobs.get(p.key);
      if (job?.state === 'failed') logger.error(`${p.name} could not be installed: ${job.error}`);
    }
    const done = plan.filter((p) => this.jobs.get(p.key)?.state === 'done').map((p) => p.key);
    for (const k of done) this.chosen.delete(k);
    if (this.allowRunning) await this.deps.allowTools(done.filter((k) => !RUNTIMES.includes(k)));
    await this.look();
    if (!this.panel?.visible) this.announce();
    if (!this.panel) this.forget();
  }

  /** The end of an install, when the page is not there to say it. */
  private announce(): void {
    const text = `Decompilator: ${resultText(this.jobs)}`;
    const failed = [...this.jobs.values()].some((j) => j.state === 'failed');
    const shown = failed ? vscode.window.showWarningMessage(text, 'Show Tools') : vscode.window.showInformationMessage(text, 'Show Tools');
    void shown.then((choice) => (choice ? this.open() : undefined));
  }

  private async useOwn(tool: SetupTool | undefined): Promise<void> {
    if (!tool?.setting) return;
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Use This',
      title: `Where is your ${tool.name}? (the program, a JAR or its folder)`,
    });
    const target = picked?.[0];
    if (!target) return;
    await vscode.workspace.getConfiguration().update(tool.setting, target.fsPath, vscode.ConfigurationTarget.Global);
    await this.look();
  }

  private async remove(tool: SetupTool | undefined): Promise<void> {
    if (!tool?.id || tool.sizeOnDisk === 0 || this.installing) return;
    const ok = await vscode.window.showWarningMessage(
      `Remove the downloaded ${tool.name} (${formatBytes(tool.sizeOnDisk)})?`,
      { modal: true, detail: 'Decompilator asks before it downloads it again, when a file needs it.' },
      'Remove',
    );
    if (ok !== 'Remove') return;
    await this.deps.manager.remove(tool.id);
    await this.look();
  }

  private fail(err: unknown): void {
    this.deps.logger.error(`tools page: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    void vscode.window.showErrorMessage(`Decompilator: ${errorMessage(err)}`);
    this.show();
  }
}
