import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Dirent } from 'node:fs';
import type { CacheEntry, ResultCache } from '../core/cache.js';
import type { LayerNode, LayersRecord, LayerStatus } from '../core/layers.js';
import { sortForDisplay } from '../core/pipeline.js';
import { describeLayer } from '../core/report.js';
import { formatBytes } from '../core/util/bytes.js';
import { outputUri } from './fsProvider.js';

export const VIEW_ID = 'decompilator.results';
const MAX_CHILDREN = 2000;
const MAX_RESULTS = 200;

/** A result the user started: the first layer of a run. */
export class ResultNode {
  readonly kind = 'result';
  /** The saved layer tree, once read. */
  layers: LayersRecord | undefined;
  layersLoaded = false;
  constructor(public entry: CacheEntry) {}
  get key(): string {
    return `${this.entry.sha256}/${this.entry.handlerId}`;
  }
}

/** A file found inside another one, and what became of it. */
export class LayerTreeNode {
  readonly kind = 'layer';
  constructor(
    readonly root: ResultNode,
    readonly parent: ResultNode | LayerTreeNode,
    readonly layer: LayerNode,
    /** Its own result, when it has one. */
    readonly result: ResultNode | undefined,
  ) {}
  /** Where the file is: inside the parent layer's output. */
  sourceUri(): vscode.Uri | undefined {
    const parentEntry = this.parent instanceof ResultNode ? this.parent.entry : this.parent.result?.entry;
    return parentEntry ? outputUri(parentEntry.sha256, parentEntry.handlerId, this.layer.path) : undefined;
  }
}

export class PathNode {
  readonly kind = 'path';
  constructor(
    readonly result: ResultNode,
    readonly parent: Node,
    readonly rel: string,
    readonly isDirectory: boolean,
  ) {}
}

export class InfoNode {
  readonly kind = 'info';
  constructor(
    readonly parent: Node,
    readonly label: string,
    readonly command?: vscode.Command | undefined,
    readonly icon = 'info',
    readonly tooltip?: string | undefined,
  ) {}
}

export type Node = ResultNode | LayerTreeNode | PathNode | InfoNode;

const STATUS_ICONS: Record<LayerStatus, [string, string | undefined]> = {
  ok: ['pass', 'testing.iconPassed'],
  cached: ['pass', 'testing.iconPassed'],
  linked: ['link', undefined],
  failed: ['error', 'testing.iconFailed'],
  unavailable: ['circle-slash', undefined],
  declined: ['circle-slash', undefined],
  limit: ['stop-circle', 'list.warningForeground'],
  timeout: ['watch', 'list.warningForeground'],
  cancelled: ['close', undefined],
  pending: ['ellipsis', undefined],
};

/**
 * The "Decompilator" view in the Explorer: one entry per run the user started. A run
 * that went through layers shows them as nested nodes (status icon, handler), each with
 * its own files; files left alone are summed up in one line.
 */
export class ResultsTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly nodes = new Map<string, ResultNode>();

  constructor(
    private readonly cache: ResultCache,
    private readonly isFinishing: (entry: CacheEntry) => boolean = () => false,
  ) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  /** The node for a result, creating it if the tree has not listed it yet. */
  nodeFor(entry: CacheEntry): ResultNode {
    const key = `${entry.sha256}/${entry.handlerId}`;
    let node = this.nodes.get(key);
    if (node) {
      node.entry = entry;
      node.layersLoaded = false;
    } else {
      node = new ResultNode(entry);
      this.nodes.set(key, node);
    }
    return node;
  }

  private async layersOf(node: ResultNode): Promise<LayersRecord | undefined> {
    if (!node.layersLoaded) {
      node.layers = await this.cache.readLayers(node.entry);
      node.layersLoaded = true;
    }
    return node.layers;
  }

  async getChildren(element?: Node): Promise<Node[]> {
    if (!element) {
      const entries = (await this.cache.listRoots()).slice(0, MAX_RESULTS);
      const keep = new Set(entries.map((e) => `${e.sha256}/${e.handlerId}`));
      for (const key of [...this.nodes.keys()]) if (!keep.has(key)) this.nodes.delete(key);
      return entries.map((e) => this.nodeFor(e));
    }
    if (element instanceof InfoNode) return [];
    if (element instanceof ResultNode) {
      const children: Node[] = [
        new InfoNode(element, 'Run details', { command: 'decompilator.results.showDetails', title: 'Show Run Details', arguments: [element] }),
      ];
      const { related } = element.entry.record;
      if (related) {
        children.push(
          new InfoNode(element, `Launcher only: decompile ${related.name}`, { command: 'decompilator.decompile', title: 'Decompile', arguments: [vscode.Uri.file(related.path)] }, 'rocket', related.reason),
        );
      }
      children.push(...this.nativeNodes(element));
      const layers = await this.layersOf(element);
      if (layers) children.push(...(await this.layerChildren(element, element, layers, layers.nodes[0])), ...this.summary(element, layers));
      children.push(...(await this.files(element, element, '')));
      return children;
    }
    if (element instanceof LayerTreeNode) {
      const layers = await this.layersOf(element.root);
      const children: Node[] = [];
      if (element.layer.reason && element.layer.status !== 'ok' && element.layer.status !== 'cached') {
        children.push(new InfoNode(element, element.layer.reason.split('\n')[0] ?? '', undefined, 'info', element.layer.reason));
      }
      if (layers) children.push(...(await this.layerChildren(element.root, element, layers, element.layer)));
      if (element.result) children.push(...(await this.files(element.result, element, '')));
      return children;
    }
    return this.files(element.result, element, element.rel);
  }

  /** What is still to come for a native program: the full analysis, and functions not decompiled yet. */
  private nativeNodes(element: ResultNode): Node[] {
    const { native } = element.entry.record;
    const out: Node[] = [];
    if (native?.quick) {
      out.push(
        this.isFinishing(element.entry)
          ? new InfoNode(element, 'Quick look: the full analysis is running (click to stop it)', { command: 'decompilator.results.stopAnalysis', title: 'Stop the Full Analysis', arguments: [element] }, 'loading~spin', 'This result was made with a lighter analysis. The full one replaces it when it is finished; the status bar shows how far it is.')
          : new InfoNode(element, 'Quick look: run the full analysis', { command: 'decompilator.results.finishAnalysis', title: 'Run the Full Analysis', arguments: [element] }, 'beaker', 'This result was made with a lighter analysis: some functions, names, types and switch statements are missing or less exact.'),
      );
    }
    if (native && native.pending > 0) {
      out.push(
        new InfoNode(element, `Decompile the other ${native.pending.toLocaleString('en-US')} functions`, { command: 'decompilator.results.decompileAll', title: 'Decompile All Functions', arguments: [element] }, 'run-all', 'A function is decompiled when you open it. Decompile them all to search the whole program.'),
      );
    }
    return out;
  }

  private async layerChildren(root: ResultNode, parent: ResultNode | LayerTreeNode, layers: LayersRecord, layer: LayerNode | undefined): Promise<Node[]> {
    if (!layer) return [];
    const out: Node[] = [];
    for (const id of sortForDisplay(layers.nodes, layer.children)) {
      const n = layers.nodes[id];
      if (!n) continue;
      let result: ResultNode | undefined;
      if (n.result && (n.status === 'ok' || n.status === 'cached')) {
        const entry = await this.cache.get(n.result.sha256, n.result.handlerId);
        if (entry) result = new ResultNode(entry);
      }
      out.push(new LayerTreeNode(root, parent, n, result));
    }
    if (layer.deeper && layers.mode === 'follow') {
      out.push(
        new InfoNode(parent, 'More inside: run "Decompile Deeply" to open it', {
          command: 'decompilator.decompileDeeply',
          title: 'Decompile Deeply',
          arguments: [root],
        }, 'layers'),
      );
    }
    return out;
  }

  private summary(parent: ResultNode, layers: LayersRecord): Node[] {
    const out: Node[] = [];
    const skipped = layers.skipped.reduce((n, s) => n + s.count, 0);
    if (skipped > 0) {
      const top = layers.skipped.slice(0, 3).map((s) => `${s.count.toLocaleString('en-US')} ${s.label}`).join(', ');
      const tip = layers.skipped.map((s) => `${s.count.toLocaleString('en-US')} ${s.label}${s.examples.length ? ` (e.g. ${s.examples.slice(0, 3).join(', ')})` : ''}`).join('\n');
      out.push(new InfoNode(parent, `Left alone: ${top}${layers.skipped.length > 3 ? ', …' : ''}`, { command: 'decompilator.results.showDetails', title: 'Show Run Details', arguments: [parent] }, 'eye-closed', tip));
    }
    for (const l of layers.limits) out.push(new InfoNode(parent, l, undefined, 'warning'));
    return out;
  }

  private async files(result: ResultNode, parent: Node, rel: string): Promise<Node[]> {
    const children: Node[] = [];
    let entries: Dirent[];
    try {
      entries = await fs.readdir(path.join(result.entry.outputDir, ...rel.split('/').filter(Boolean)), { withFileTypes: true });
    } catch {
      children.push(new InfoNode(parent, 'The output is missing. Run "Decompile Again".', undefined, 'warning'));
      return children;
    }
    const sorted = entries
      .filter((e) => e.isDirectory() || e.isFile())
      .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const e of sorted.slice(0, MAX_CHILDREN)) {
      children.push(new PathNode(result, parent, rel ? `${rel}/${e.name}` : e.name, e.isDirectory()));
    }
    if (sorted.length > MAX_CHILDREN) {
      children.push(
        new InfoNode(parent, `${(sorted.length - MAX_CHILDREN).toLocaleString('en-US')} more not shown: use "Add to Workspace" to browse and search all`, {
          command: 'decompilator.results.addToWorkspace',
          title: 'Add to Workspace',
          arguments: [result],
        }),
      );
    }
    return children;
  }

  getParent(element: Node): Node | undefined {
    return element instanceof ResultNode ? undefined : element.parent;
  }

  getTreeItem(element: Node): vscode.TreeItem {
    if (element instanceof ResultNode) {
      const r = element.entry.record;
      const item = new vscode.TreeItem(r.source.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `result:${element.key}`;
      item.description = r.handler.displayName;
      item.contextValue = `decompilatorResult${r.primary ? '.withPrimary' : ''}${(r.native?.pending ?? 0) > 0 ? '.pendingFunctions' : ''}`;
      item.iconPath = new vscode.ThemeIcon(r.warnings.length > 0 ? 'warning' : 'file-binary');
      const tip = new vscode.MarkdownString(undefined, false);
      tip.appendMarkdown(`**${escapeMd(r.source.name)}**\n\n`);
      tip.appendMarkdown(`${escapeMd(r.format.label)}\n\n`);
      tip.appendMarkdown(`Source: ${escapeMd(r.source.path)}\n\n`);
      tip.appendMarkdown(`Output: ${r.stats.files.toLocaleString('en-US')} file(s), ${formatBytes(r.stats.bytes)}\n\n`);
      if (r.tool) tip.appendMarkdown(`Tool: ${escapeMd(r.tool.name)}${r.tool.version ? ` ${escapeMd(r.tool.version)}` : ''}\n\n`);
      if (r.warnings.length > 0) tip.appendMarkdown(`Warnings:\n${r.warnings.map((w) => `- ${escapeMd(w)}`).join('\n')}`);
      item.tooltip = tip;
      return item;
    }
    if (element instanceof LayerTreeNode) {
      const n = element.layer;
      const expandable = n.children.length > 0 || element.result !== undefined || (n.reason !== undefined && n.status !== 'ok' && n.status !== 'cached');
      const item = new vscode.TreeItem(n.name, expandable ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      item.id = `layer:${element.root.key}:${n.id}`;
      item.description = describeLayer(n);
      const [icon, color] = STATUS_ICONS[n.status];
      item.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
      item.contextValue = element.result?.entry.record.primary ? 'decompilatorLayer.withPrimary' : 'decompilatorLayer';
      const tip = new vscode.MarkdownString(undefined, false);
      tip.appendMarkdown(`**${escapeMd(n.path)}**\n\n`);
      if (n.format) tip.appendMarkdown(`${escapeMd(n.format.label)}\n\n`);
      if (n.note) tip.appendMarkdown(`${escapeMd(n.note)}\n\n`);
      tip.appendMarkdown(`${escapeMd(describeLayer(n))}${n.size ? `, ${formatBytes(n.size)}` : ''}\n\n`);
      if (n.reason) tip.appendMarkdown(`${escapeMd(n.reason)}\n\n`);
      if (n.warnings.length > 0) tip.appendMarkdown(`Warnings:\n${n.warnings.map((w) => `- ${escapeMd(w)}`).join('\n')}`);
      item.tooltip = tip;
      return item;
    }
    if (element instanceof PathNode) {
      const { sha256, handlerId } = element.result.entry;
      const uri = outputUri(sha256, handlerId, element.rel);
      const name = element.rel.slice(element.rel.lastIndexOf('/') + 1);
      const item = new vscode.TreeItem(
        uri,
        element.isDirectory ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
      );
      item.id = `path:${element.result.key}:${pathOwner(element)}:${element.rel}`;
      item.label = name;
      if (element.isDirectory) {
        item.iconPath = vscode.ThemeIcon.Folder;
        item.contextValue = 'decompilatorFolder';
      } else {
        item.iconPath = vscode.ThemeIcon.File;
        item.contextValue = 'decompilatorFile';
        item.command = { command: 'vscode.open', title: 'Open', arguments: [uri] };
      }
      return item;
    }
    const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon(element.icon);
    if (element.tooltip) item.tooltip = element.tooltip;
    if (element.command) item.command = element.command;
    return item;
  }
}

/** Tree item ids must be unique: the same result can appear under several runs. */
function pathOwner(node: PathNode): string {
  let p: Node | undefined = node.parent;
  while (p && !(p instanceof ResultNode) && !(p instanceof LayerTreeNode)) p = (p as PathNode | InfoNode).parent;
  if (p instanceof LayerTreeNode) return `${p.root.key}#${p.layer.id}`;
  return p instanceof ResultNode ? p.key : '';
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}
