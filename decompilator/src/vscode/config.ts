import * as vscode from 'vscode';

/** Settings, read fresh each time so changes apply without a reload. */
export interface Config {
  javaPath: string;
  ghidraPath: string;
  confirmExternalProcess: boolean;
  cacheMaxBytes: number;
  processTimeoutMs: number;
}

export function readConfig(): Config {
  const c = vscode.workspace.getConfiguration('decompilator');
  const cacheMb = c.get<number>('cache.maxSizeMB', 2048);
  const timeoutMin = c.get<number>('processTimeoutMinutes', 30);
  return {
    javaPath: c.get<string>('java.path', ''),
    ghidraPath: c.get<string>('ghidra.path', ''),
    confirmExternalProcess: c.get<boolean>('security.confirmExternalProcess', true),
    cacheMaxBytes: Math.max(50, Number.isFinite(cacheMb) ? cacheMb : 2048) * 1024 * 1024,
    processTimeoutMs: Math.max(1, Number.isFinite(timeoutMin) ? timeoutMin : 30) * 60 * 1000,
  };
}
