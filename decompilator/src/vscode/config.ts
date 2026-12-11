import * as vscode from 'vscode';
import type { ToolSettings } from '../core/toolchain/toolbox.js';

/** Settings, read fresh each time so changes apply without a reload. */
export interface Config {
  tools: ToolSettings;
  confirmExternalProcess: boolean;
  autoDownload: boolean;
  cacheMaxBytes: number;
  processTimeoutMs: number;
}

export function readConfig(): Config {
  const c = vscode.workspace.getConfiguration('decompilator');
  const cacheMb = c.get<number>('cache.maxSizeMB', 2048);
  const timeoutMin = c.get<number>('processTimeoutMinutes', 30);
  const str = (key: string): string => c.get<string>(key, '');
  return {
    // Machine-scoped in package.json: VS Code ignores workspace values for these.
    tools: {
      javaPath: str('java.path'),
      ghidraPath: str('ghidra.path'),
      jadxPath: str('jadx.path'),
      vineflowerPath: str('vineflower.path'),
      cfrPath: str('cfr.path'),
      wabtPath: str('wabt.path'),
      ilspycmdPath: str('ilspycmd.path'),
      dotnetPath: str('dotnet.path'),
      sevenZipPath: str('sevenZip.path'),
      upxPath: str('upx.path'),
      innoextractPath: str('innoextract.path'),
      lessmsiPath: str('lessmsi.path'),
      pycdcPath: str('pycdc.path'),
    },
    confirmExternalProcess: c.get<boolean>('security.confirmExternalProcess', true),
    autoDownload: c.get<boolean>('toolchain.autoDownload', false),
    cacheMaxBytes: Math.max(50, Number.isFinite(cacheMb) ? cacheMb : 2048) * 1024 * 1024,
    processTimeoutMs: Math.max(1, Number.isFinite(timeoutMin) ? timeoutMin : 30) * 60 * 1000,
  };
}
