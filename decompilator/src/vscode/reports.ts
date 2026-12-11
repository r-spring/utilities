import * as vscode from 'vscode';

export const REPORT_SCHEME = 'decompilator-report';

/** Read-only Markdown documents for detection reports and run details. */
export class ReportProvider implements vscode.TextDocumentContentProvider {
  private readonly docs = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private counter = 0;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.toString()) ?? '# Report no longer available\n\nRun the command again to regenerate it.\n';
  }

  async show(title: string, markdown: string): Promise<void> {
    const safeTitle = title.replace(/[\\/:*?"<>|#%]/g, '_').slice(0, 80);
    const uri = vscode.Uri.from({ scheme: REPORT_SCHEME, path: `/${safeTitle}.md`, query: String(++this.counter) });
    this.docs.set(uri.toString(), markdown);
    if (this.docs.size > 30) {
      const oldest = this.docs.keys().next().value;
      if (oldest !== undefined) this.docs.delete(oldest);
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true });
  }
}
