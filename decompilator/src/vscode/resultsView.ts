import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Dirent } from 'node:fs';
import type { CacheEntry, ResultCache } from '../core/cache.js';
import { formatBytes } from '../core/util/bytes.js';
import { outputUri } from './fsProvider.js';

export const VIEW_ID = 'decompilator.results';
const MAX_CHILDREN = 2000;
const MAX_RESULTS = 200;

export class ResultNode {
  readonly kind = 'result';
  constructor(public entry: CacheEntry) {}
  get key(): string {
    return `${this.entry.sha256}/${this.entry.handlerId}`;
  }
}

export class PathNode {
  readonly kind = 'path';
  constructor(
    readonly result: ResultNode,
    readonly parent: ResultNode | PathNode,
    readonly rel: string,
    readonly isDirectory: boolean,
  ) {}
}

export class InfoNode {
  readonly kind = 'info';
  constructor(
    readonly parent: ResultNode | PathNode,
    readonly label: string,
    readonly command?: vscode.Command | undefined,
    readonly icon = 'info',
  ) {}
}

export type Node = ResultNode | PathNode | InfoNode;

/** The "Decompilator" view in the Explorer: one entry per cached result, with its files below. */
export class ResultsTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly nodes = new Map<string, ResultNode>();

  constructor(private readonly cache: ResultCache) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  /** The node for a result, creating it if the tree has not listed it yet. */
  nodeFor(entry: CacheEntry): ResultNode {
    const key = `${entry.sha256}/${entry.handlerId}`;
    let node = this.nodes.get(key);
    if (node) node.entry = entry;
    else {
      node = new ResultNode(entry);
      this.nodes.set(key, node);
    }
    return node;
  }

  async getChildren(element?: Node): Promise<Node[]> {
    if (!element) {
      const entries = (await this.cache.list()).slice(0, MAX_RESULTS);
      const keep = new Set(entries.map((e) => `${e.sha256}/${e.handlerId}`));
      for (const key of [...this.nodes.keys()]) if (!keep.has(key)) this.nodes.delete(key);
      return entries.map((e) => this.nodeFor(e));
    }
    if (element instanceof InfoNode) return [];
    const result = element instanceof ResultNode ? element : element.result;
    const rel = element instanceof ResultNode ? '' : element.rel;
    const children: Node[] = [];
    if (element instanceof ResultNode) {
      children.push(
        new InfoNode(element, 'Run details', {
          command: 'decompilator.results.showDetails',
          title: 'Show Run Details',
          arguments: [element],
        }),
      );
    }
    let entries: Dirent[];
    try {
      entries = await fs.readdir(path.join(result.entry.outputDir, ...rel.split('/').filter(Boolean)), { withFileTypes: true });
    } catch {
      children.push(new InfoNode(element, 'The output is missing. Run "Decompile Again".', undefined, 'warning'));
      return children;
    }
    const sorted = entries
      .filter((e) => e.isDirectory() || e.isFile())
      .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const e of sorted.slice(0, MAX_CHILDREN)) {
      children.push(new PathNode(result, element, rel ? `${rel}/${e.name}` : e.name, e.isDirectory()));
    }
    if (sorted.length > MAX_CHILDREN) {
      children.push(
        new InfoNode(element, `${(sorted.length - MAX_CHILDREN).toLocaleString('en-US')} more not shown: use "Add to Workspace" to browse and search all`, {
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
      item.contextValue = r.primary ? 'decompilatorResult.withPrimary' : 'decompilatorResult';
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
    if (element instanceof PathNode) {
      const { sha256, handlerId } = element.result.entry;
      const uri = outputUri(sha256, handlerId, element.rel);
      const name = element.rel.slice(element.rel.lastIndexOf('/') + 1);
      const item = new vscode.TreeItem(
        uri,
        element.isDirectory ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
      );
      item.id = `path:${element.result.key}:${element.rel}`;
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
    if (element.command) item.command = element.command;
    return item;
  }
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}
