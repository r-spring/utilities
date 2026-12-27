import * as vscode from 'vscode';
import type { ToolSettings } from '../core/toolchain/toolbox.js';
import { DEFAULT_LAYER_LIMITS, type LayerLimits } from '../core/layers.js';

/** "largePrograms": a full analysis of a smaller one is soon finished anyway. */
const QUICK_LOOK_BYTES = 20 * 1024 * 1024;

/** Settings, read fresh each time so changes apply without a reload. */
export interface Config {
  tools: ToolSettings;
  confirmExternalProcess: boolean;
  autoDownload: boolean;
  cacheMaxBytes: number;
  processTimeoutMs: number;
  /** Native programs of at least this size get a quick look first; undefined: none do. */
  quickLookBytes: number | undefined;
  /** Time limit of the full analysis after a quick look. */
  backgroundAnalysisMs: number;
  /** Layered runs ("Decompile Deeply", and the main files "Decompile" follows). */
  deep: { limits: LayerLimits; decompileNativeCode: boolean };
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
      innounpPath: str('innounp.path'),
      lessmsiPath: str('lessmsi.path'),
      pycdcPath: str('pycdc.path'),
      rustEnginePath: str('rustEngine.path'),
    },
    confirmExternalProcess: c.get<boolean>('security.confirmExternalProcess', true),
    autoDownload: c.get<boolean>('toolchain.autoDownload', false),
    cacheMaxBytes: Math.max(50, Number.isFinite(cacheMb) ? cacheMb : 2048) * 1024 * 1024,
    processTimeoutMs: Math.max(1, Number.isFinite(timeoutMin) ? timeoutMin : 30) * 60 * 1000,
    quickLookBytes: { largePrograms: QUICK_LOOK_BYTES, always: 0, never: undefined }[c.get<'largePrograms' | 'always' | 'never'>('quickLook', 'largePrograms')],
    backgroundAnalysisMs: num(c, 'backgroundAnalysisMinutes', 360, 1, 7 * 24 * 60) * 60 * 1000,
    deep: {
      limits: {
        ...DEFAULT_LAYER_LIMITS,
        maxDepth: num(c, 'deep.maxDepth', DEFAULT_LAYER_LIMITS.maxDepth, 1, 20),
        maxNodes: num(c, 'deep.maxFiles', DEFAULT_LAYER_LIMITS.maxNodes, 1, 10_000),
        maxTotalBytes: num(c, 'deep.maxSizeMB', DEFAULT_LAYER_LIMITS.maxTotalBytes / 1024 / 1024, 50, 1024 * 1024) * 1024 * 1024,
        maxWallMs: num(c, 'deep.maxMinutes', DEFAULT_LAYER_LIMITS.maxWallMs / 60000, 1, 24 * 60) * 60 * 1000,
        maxNodeMs: num(c, 'deep.maxMinutesPerFile', DEFAULT_LAYER_LIMITS.maxNodeMs / 60000, 1, 24 * 60) * 60 * 1000,
      },
      decompileNativeCode: c.get<boolean>('deep.decompileNativeCode', false),
    },
  };
}

function num(c: vscode.WorkspaceConfiguration, key: string, fallback: number, min: number, max: number): number {
  const v = c.get<number>(key, fallback);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}
