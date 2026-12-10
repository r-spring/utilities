'use strict';
const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { groupsFor, conversationRoute, cleanTitle, hasConversationEditor, CONVERSATION_EDITOR, CONVERSATION_SCHEME } = require('./model');
const { discoverHome, localFolder } = require('./host');

class Organizer {
  constructor(context) {
    this.context = context;
    this.events = new vscode.EventEmitter(); this.onDidChangeTreeData = this.events.event;
    this.chats = []; this.groups = []; this.host = null; this.error = null; this.warnings = [];
    this.scope = context.workspaceState.get('scope', 'workspace');
    this.metadata = context.globalState.get('chatMetadata', {});
    this.query = ''; this.requestId = 0; this.pending = new Map(); this.disposed = false; this.generation = 0;
    this.output = vscode.window.createOutputChannel('Codex Chats');
    this.tree = vscode.window.createTreeView('codexChats.projects', { treeDataProvider: this, showCollapseAll: true });
    context.subscriptions.push(this.events, this.tree, this.output, { dispose: () => this.dispose() });
    this.worker = new Worker(path.join(__dirname, 'catalog-worker.js'));
    this.worker.on('message', ({ requestId, result, error }) => {
      const pending = this.pending.get(requestId); if (!pending) return;
      clearTimeout(pending.timer); this.pending.delete(requestId);
      error ? pending.reject(new Error(error)) : pending.resolve(result);
    });
    this.worker.on('error', error => { this.workerError = error; this.failPending(error); });
    this.worker.on('exit', code => { if (!this.disposed) { this.workerError = new Error(`Catalog worker exited (${code}). Reload this window to restart it.`); this.failPending(this.workerError); } });
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => this.rebuild()));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('codexChats') || event.affectsConfiguration('chatgpt.runCodexInWindowsSubsystemForLinux')) {
        this.host = null; this.generation++; this.chats = []; this.rebuild(); this.schedule();
        void (this.refreshing || Promise.resolve()).then(() => this.refresh());
      }
    }));
    context.subscriptions.push(this.tree.onDidChangeVisibility(e => { if (e.visible) void this.refresh(); }));
    this.schedule(); this.ready = this.refresh();
  }
  config() { return vscode.workspace.getConfiguration('codexChats'); }
  schedule() {
    clearInterval(this.interval);
    const seconds = this.config().get('refreshSeconds', 15);
    if (seconds > 0) this.interval = setInterval(() => { if (this.tree.visible) void this.refresh(); }, Math.max(5, seconds) * 1000);
  }
  failPending(error) { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); } this.pending.clear(); }
  dispose() { this.disposed = true; clearInterval(this.interval); this.failPending(new Error('Organizer closed.')); void this.worker.terminate(); }
  read(home) {
    if (this.workerError) return Promise.reject(this.workerError);
    return new Promise((resolve, reject) => {
      const requestId = ++this.requestId;
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('Reading Codex history timed out. Check the Codex Home setting and refresh.')); }, 60000);
      this.pending.set(requestId, { resolve, reject, timer }); this.worker.postMessage({ requestId, home });
    });
  }
  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
  async doRefresh() {
    const generation = this.generation;
    try {
      this.tree.message = 'Reading Codex chats…';
      const host = this.host || await discoverHome({ override: this.config().get('codexHome', ''), useWsl: vscode.workspace.getConfiguration('chatgpt').get('runCodexInWindowsSubsystemForLinux', false) });
      if (this.disposed || generation !== this.generation) return;
      this.host = host;
      const result = await this.read(host.home);
      if (this.disposed || generation !== this.generation) return;
      this.chats = result.chats; this.mode = result.mode; this.warnings = result.warnings; this.error = null;
      this.output.appendLine(`${new Date().toISOString()} Read ${this.chats.length} records via ${result.mode} from ${host.home}`);
      for (const warning of this.warnings) this.output.appendLine(warning);
    } catch (error) {
      if (this.disposed || generation !== this.generation) return;
      this.error = error.message; this.output.appendLine(`ERROR: ${error.message}`);
    }
    this.rebuild();
  }
  roots() { return (vscode.workspace.workspaceFolders || []).map(f => ({ path: f.uri.fsPath, name: f.name })); }
  rebuild() {
    if (this.disposed) return;
    this.metadata = this.context.globalState.get('chatMetadata', {});
    this.groups = groupsFor(this.chats, { roots: this.roots(), distro: this.host?.distro, scope: this.scope, query: this.query,
      otherSources: this.config().get('includeOtherSources', false), archived: this.config().get('showArchived', false), metadata: this.metadata });
    const total = this.groups.reduce((sum, group) => sum + group.chats.length, 0);
    this.tree.description = this.scope === 'workspace' ? 'Current workspace' : 'All projects';
    this.tree.message = this.error ? `Could not refresh: ${this.error}${this.chats.length ? ' Showing the last successful read.' : ''}`
      : this.warnings.length ? `${total} chats · Limited history metadata. See Codex Chats output for details.`
      : this.query ? `${total} matches for “${this.query}”` : undefined;
    void vscode.commands.executeCommand('setContext', 'codexChats.allProjects', this.scope === 'all');
    void vscode.commands.executeCommand('setContext', 'codexChats.searching', Boolean(this.query));
    this.events.fire();
  }
  getChildren(element) { return element?.kind === 'project' ? element.chats : element ? [] : this.groups; }
  getTreeItem(element) {
    if (element.kind === 'project') {
      const item = new vscode.TreeItem(element.label, element.current ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `project:${element.key}`; item.description = `${element.chats.length}${element.current ? ' · current' : ''}`;
      item.tooltip = element.path; item.iconPath = new vscode.ThemeIcon(element.current ? 'folder-opened' : 'folder'); item.contextValue = 'project';
      return item;
    }
    const item = new vscode.TreeItem(element.title, vscode.TreeItemCollapsibleState.None);
    item.id = `chat:${element.key}`; item.contextValue = element.pinned ? 'pinnedChat' : 'chat';
    item.iconPath = new vscode.ThemeIcon(element.pinned ? 'pinned' : element.archived ? 'archive' : 'comment-discussion');
    const date = element.updatedAt ? new Date(element.updatedAt).toLocaleDateString() : '';
    item.description = [element.branch, date, element.archived ? 'archived' : ''].filter(Boolean).join(' · ');
    // Plain string tooltips keep transcript-derived text from becoming executable Markdown.
    item.tooltip = [element.title, element.cwd, element.branch && `Branch: ${element.branch}`, element.updatedAt && `Updated: ${new Date(element.updatedAt).toLocaleString()}`, `Conversation: ${element.id}`, element.alias && 'Name is local to Codex Chats.'].filter(Boolean).join('\n');
    item.command = { command: 'codexChats.open', title: 'Open in Codex', arguments: [element] };
    return item;
  }
  async setScope(scope) {
    if (!['workspace', 'all'].includes(scope)) throw new Error('Unknown chat scope.');
    this.scope = scope; await this.context.workspaceState.update('scope', scope); this.rebuild();
  }
  async updateMetadata(chat, changes) {
    const record = this.findChat(chat);
    // Re-read before each mutation so other VS Code windows' updates are not cached here.
    this.metadata = this.context.globalState.get('chatMetadata', {});
    this.metadata = { ...this.metadata, [record.key]: { ...this.metadata[record.key], ...changes } };
    await this.context.globalState.update('chatMetadata', this.metadata); this.rebuild();
  }
  findChat(chat) {
    const record = this.chats.find(c => c.key === chat?.key);
    if (!record) throw new Error('This chat is no longer in the catalog. Refresh and try again.');
    return record;
  }
  async open(chat) {
    const record = this.findChat(chat), route = conversationRoute(record.id);
    const codex = vscode.extensions.getExtension('openai.chatgpt');
    if (!codex) throw new Error('Install the official OpenAI Codex extension in this VS Code window first.');
    // Codex does not publish an API for this. Fail clearly if a future version removes its editor.
    if (!hasConversationEditor(codex.packageJSON)) throw new Error('This Codex version uses a different conversation editor. The organizer navigation adapter needs an update.');
    await codex.activate();
    const uri = vscode.Uri.from({ scheme: CONVERSATION_SCHEME, authority: 'route', path: route });
    await vscode.commands.executeCommand('vscode.openWith', uri, CONVERSATION_EDITOR, { preview: false, preserveFocus: false, viewColumn: vscode.ViewColumn.Active });
    return uri;
  }
  async openProject(element) {
    const cwd = element.kind === 'project' ? element.path : this.findChat(element).cwd;
    const folder = localFolder(cwd, this.host?.distro);
    if (!(await fs.stat(folder)).isDirectory()) throw new Error('The original project folder is no longer available.');
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });
  }
  snapshot() { return { scope: this.scope, groups: this.groups, host: this.host, error: this.error, mode: this.mode, warnings: this.warnings }; }
}
function activate(context) {
  const organizer = new Organizer(context);
  const register = (name, callback) => context.subscriptions.push(vscode.commands.registerCommand(`codexChats.${name}`, async (...args) => {
    try { return await callback(...args); }
    catch (error) { organizer.output.appendLine(`ERROR: ${error.message}`); void vscode.window.showErrorMessage(`Codex Chats: ${error.message}`); }
  }));
  register('show', () => vscode.commands.executeCommand('codexChats.projects.focus'));
  register('refresh', () => organizer.refresh());
  register('showAll', () => organizer.setScope('all'));
  register('showWorkspace', () => organizer.setScope('workspace'));
  register('open', chat => organizer.open(chat));
  register('openProject', element => organizer.openProject(element));
  register('pin', chat => organizer.updateMetadata(chat, { pinned: true }));
  register('unpin', chat => organizer.updateMetadata(chat, { pinned: false }));
  register('rename', async chat => {
    const value = await vscode.window.showInputBox({ title: 'Chat name in Codex Chats', prompt: 'This display name stays in the organizer. Leave blank to use the Codex title.', value: organizer.metadata[chat.key]?.alias || chat.title });
    if (value !== undefined) await organizer.updateMetadata(chat, { alias: cleanTitle(value) || undefined });
  });
  register('filter', async () => {
    const value = await vscode.window.showInputBox({ title: 'Filter Codex chats', prompt: 'Search titles, folders, branches, or conversation IDs in the selected scope.', value: organizer.query });
    if (value !== undefined) { organizer.query = value; organizer.rebuild(); }
  });
  register('clearFilter', () => { organizer.query = ''; organizer.rebuild(); });
  register('search', async () => {
    await organizer.refresh();
    const choices = organizer.groups.flatMap(group => group.chats.map(chat => ({ label: chat.title, description: group.label, detail: chat.cwd, chat })));
    const selected = await vscode.window.showQuickPick(choices, { title: `Codex Chats · ${organizer.scope === 'workspace' ? 'Current workspace' : 'All projects'}`, matchOnDescription: true, matchOnDetail: true, placeHolder: 'Find a conversation to open in Codex' });
    if (selected) await organizer.open(selected.chat);
  });
  register('showOutput', () => organizer.output.show());
  register('settings', () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:bottobot.codex-chat-organizer'));
  return { ready: organizer.ready, refresh: () => organizer.refresh(), snapshot: () => organizer.snapshot(), setScope: scope => organizer.setScope(scope),
    updateMetadata: (chat, changes) => organizer.updateMetadata(chat, changes), open: chat => organizer.open(chat), getTreeItem: node => organizer.getTreeItem(node) };
}
module.exports = { activate };
