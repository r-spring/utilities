import * as vscode from 'vscode';
import { Asset, ServiceGroup, TypeGroup, classifyError, consoleUrl, groupAssets } from './assets';
import { ASSET_LIMIT, GcloudError, enableService, searchAssets } from './gcloud';
import { Profile } from './profiles';

export interface ResourcesHost {
  gcloud(): string;
  current(): Profile | undefined;
  onDidChangeProfile: vscode.Event<void>;
}

type Node =
  | { kind: 'message'; label: string; description?: string; tooltip?: string; icon: string; command?: vscode.Command }
  | { kind: 'service'; group: ServiceGroup }
  | { kind: 'type'; service: ServiceGroup; group: TypeGroup }
  | { kind: 'asset'; asset: Asset };

type Status = 'idle' | 'loading' | 'ready' | 'no-project' | 'api-disabled' | 'permission' | 'error';

const SERVICE_ICON: Record<string, string> = {
  'run.googleapis.com': 'server-process',
  'storage.googleapis.com': 'archive',
  'firestore.googleapis.com': 'database',
  'bigquery.googleapis.com': 'table',
  'cloudtasks.googleapis.com': 'checklist',
  'cloudscheduler.googleapis.com': 'clock',
  'artifactregistry.googleapis.com': 'package',
  'secretmanager.googleapis.com': 'key',
  'pubsub.googleapis.com': 'broadcast',
  'iam.googleapis.com': 'shield',
  'compute.googleapis.com': 'vm',
  'logging.googleapis.com': 'output',
  'monitoring.googleapis.com': 'pulse',
  'cloudfunctions.googleapis.com': 'symbol-function',
  'cloudbuild.googleapis.com': 'tools',
  'serviceusage.googleapis.com': 'plug',
  'apikeys.googleapis.com': 'key',
  'container.googleapis.com': 'layers',
  'sqladmin.googleapis.com': 'database',
  'dns.googleapis.com': 'globe',
};

export class ResourcesProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private status: Status = 'idle';
  private message = '';
  private groups: ServiceGroup[] = [];
  private total = 0;
  private truncated = false;
  private deletedHidden = 0;
  private loadedFor = '';
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly host: ResourcesHost,
    private readonly out: vscode.OutputChannel,
  ) {
    this.disposables.push(host.onDidChangeProfile(() => this.onProfileChanged()));
  }

  /** The tree always shows the active profile's project — one notion of "active", shared with the status bar. */
  project(): string | undefined {
    return this.host.current()?.project;
  }

  private key(): string {
    const p = this.host.current();
    return `${p?.name ?? ''}|${p?.configuration ?? ''}|${this.project() ?? ''}`;
  }

  private onProfileChanged(): void {
    if (this.key() !== this.loadedFor) void this.refresh();
  }

  async enableAssetApi(): Promise<void> {
    const p = this.host.current();
    const project = this.project();
    if (!p || !project) return;
    const yes = 'Enable it';
    const choice = await vscode.window.showInformationMessage(
      `Enable the Cloud Asset API on project "${project}" as ${p.account ?? p.name}? It is free and read-only; it only lets this view list what exists.`,
      { modal: true },
      yes,
    );
    if (choice !== yes) return;
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Enabling cloudasset.googleapis.com on ${project}…` },
        () => enableService(this.host.gcloud(), project, 'cloudasset.googleapis.com', p.configuration),
      );
    } catch (e) {
      void vscode.window.showErrorMessage(`GCP Resources: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const p = this.host.current();
    const project = this.project();
    this.loadedFor = this.key();
    if (!p || !project) {
      this.status = 'no-project';
      this.groups = [];
      this.total = 0;
      this.deletedHidden = 0;
      this._onDidChangeTreeData.fire(undefined);
      return;
    }
    this.status = 'loading';
    this._onDidChangeTreeData.fire(undefined);
    try {
      const { assets, truncated, deletedHidden } = await searchAssets(this.host.gcloud(), project, p.configuration);
      // A slower earlier request must not overwrite a newer one.
      if (this.loadedFor !== this.key()) return;
      this.groups = groupAssets(assets);
      this.total = assets.length;
      this.truncated = truncated;
      this.deletedHidden = deletedHidden;
      this.status = 'ready';
      this.out.appendLine(
        `resources: ${assets.length} in ${project} as ${p.account ?? p.name}${truncated ? ' (truncated)' : ''}${deletedHidden ? `, ${deletedHidden} deleted hidden` : ''}`,
      );
    } catch (e) {
      const msg = e instanceof GcloudError || e instanceof Error ? e.message : String(e);
      this.message = msg;
      const kind = classifyError(msg);
      this.status = kind === 'api-disabled' ? 'api-disabled' : kind === 'permission' ? 'permission' : 'error';
      this.groups = [];
      this.total = 0;
      this.deletedHidden = 0;
      this.out.appendLine(`resources error (${kind}): ${msg}`);
    }
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(n: Node): vscode.TreeItem {
    switch (n.kind) {
      case 'message': {
        const t = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.None);
        t.description = n.description;
        t.tooltip = n.tooltip;
        t.iconPath = new vscode.ThemeIcon(n.icon);
        t.command = n.command;
        t.contextValue = 'message';
        return t;
      }
      case 'service': {
        const t = new vscode.TreeItem(n.group.label, vscode.TreeItemCollapsibleState.Collapsed);
        t.description = String(n.group.count);
        t.tooltip = n.group.service;
        t.iconPath = new vscode.ThemeIcon(SERVICE_ICON[n.group.service] ?? 'symbol-namespace');
        t.contextValue = 'service';
        return t;
      }
      case 'type': {
        const single = n.service.types.length === 1;
        const t = new vscode.TreeItem(
          n.group.type,
          single ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
        );
        t.description = String(n.group.assets.length);
        t.iconPath = new vscode.ThemeIcon('symbol-class');
        t.contextValue = 'type';
        return t;
      }
      case 'asset': {
        const a = n.asset;
        const t = new vscode.TreeItem(a.displayName, vscode.TreeItemCollapsibleState.None);
        t.description = [a.location, a.state && a.state !== 'ACTIVE' ? a.state : undefined].filter(Boolean).join(' · ');
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**${a.displayName}**  \n`);
        md.appendMarkdown(`\`${a.assetType}\`\n\n`);
        if (a.description) md.appendMarkdown(`${a.description}\n\n`);
        md.appendMarkdown(`- name: \`${a.name}\`\n`);
        if (a.location) md.appendMarkdown(`- location: ${a.location}\n`);
        if (a.state) md.appendMarkdown(`- state: ${a.state}\n`);
        if (a.createTime) md.appendMarkdown(`- created: ${a.createTime.slice(0, 19).replace('T', ' ')} UTC\n`);
        md.appendMarkdown('\nClick to open in the Cloud Console.');
        t.tooltip = md;
        t.iconPath = new vscode.ThemeIcon('circle-small-filled');
        t.contextValue = 'asset';
        t.command = { command: 'gcpAccountSwitcher.resources.open', title: 'Open in Cloud Console', arguments: [n] };
        return t;
      }
    }
  }

  getChildren(n?: Node): Node[] {
    if (!n) return this.roots();
    if (n.kind === 'service') {
      return n.group.types.map((g) => ({ kind: 'type', service: n.group, group: g }));
    }
    if (n.kind === 'type') return n.group.assets.map((a) => ({ kind: 'asset', asset: a }));
    return [];
  }

  private roots(): Node[] {
    const p = this.host.current();
    const project = this.project();
    const refresh: vscode.Command = { command: 'gcpAccountSwitcher.resources.refresh', title: 'Refresh' };
    switch (this.status) {
      case 'idle':
        return [{ kind: 'message', label: 'Not loaded yet', icon: 'cloud', command: refresh, description: 'click to load' }];
      case 'loading':
        return [{ kind: 'message', label: `Listing everything in ${project ?? '…'}…`, icon: 'sync~spin' }];
      case 'no-project':
        return [
          {
            kind: 'message',
            label: p ? `Profile "${p.name}" has no project` : 'No active GCP profile',
            description: 'choose one',
            icon: 'folder-opened',
            command: p
              ? { command: 'gcpAccountSwitcher.switchProject', title: 'Switch project' }
              : { command: 'gcpAccountSwitcher.switch', title: 'Switch profile' },
          },
        ];
      case 'api-disabled':
        return [
          {
            kind: 'message',
            label: `Cloud Asset API is not enabled on ${project}`,
            description: 'click to enable',
            tooltip: this.message,
            icon: 'warning',
            command: { command: 'gcpAccountSwitcher.resources.enableAssetApi', title: 'Enable Cloud Asset API' },
          },
        ];
      case 'permission':
        return [
          {
            kind: 'message',
            label: `${p?.account ?? 'This account'} cannot list ${project}`,
            description: 'switch profile or project',
            tooltip: this.message,
            icon: 'lock',
            command: { command: 'gcpAccountSwitcher.switchProject', title: 'Switch project' },
          },
        ];
      case 'error':
        return [{ kind: 'message', label: 'Could not list resources', description: 'click to retry', tooltip: this.message, icon: 'error', command: refresh }];
      case 'ready': {
        const nodes: Node[] = [
          {
            kind: 'message',
            label: `${project}`,
            description: `${p?.account ?? p?.name ?? ''} · ${this.total} resources`,
            tooltip: `Profile ${p?.name ?? '?'}\nProject ${project}\n${this.total} resources${this.truncated ? ` (first ${ASSET_LIMIT} only)` : ''}`,
            icon: 'project',
            command: { command: 'gcpAccountSwitcher.switchProject', title: 'Switch project' },
          },
        ];
        if (this.truncated) {
          nodes.push({ kind: 'message', label: `Showing the first ${ASSET_LIMIT} resources only`, icon: 'warning' });
        }
        if (this.deletedHidden) {
          nodes.push({
            kind: 'message',
            label: `${this.deletedHidden} deleted API key${this.deletedHidden === 1 ? '' : 's'} hidden`,
            tooltip: 'Google keeps deleted API keys restorable for 30 days and Cloud Asset Inventory still lists them. They are not shown here.',
            icon: 'trash',
          });
        }
        if (!this.groups.length) nodes.push({ kind: 'message', label: 'No resources found', icon: 'info' });
        for (const g of this.groups) nodes.push({ kind: 'service', group: g });
        return nodes;
      }
    }
  }

  open(n: Node | undefined): void {
    if (!n || n.kind !== 'asset') return;
    const project = this.project();
    if (!project) return;
    void vscode.env.openExternal(vscode.Uri.parse(consoleUrl(n.asset, project)));
  }

  copyName(n: Node | undefined): void {
    if (!n || n.kind !== 'asset') return;
    void vscode.env.clipboard.writeText(n.asset.name);
    void vscode.window.setStatusBarMessage('Resource name copied', 2000);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this._onDidChangeTreeData.dispose();
  }
}
