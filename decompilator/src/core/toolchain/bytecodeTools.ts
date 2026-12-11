import type { Lookup, Toolbox } from './toolbox.js';

/**
 * Lookups for the bytecode tools (unluac, LuaJIT Decompiler v2, JPEXS FFDec, heimdall,
 * de4dot). They are only ever downloaded from their pins: none of them has a common
 * system-wide install to prefer, and a copy found on PATH could be any version.
 */

export interface BytecodeTool {
  /** Manifest id. */
  id: string;
  name: string;
  /** What it is for, shown in Manage Tools. */
  usedFor: string;
}

export const BYTECODE_TOOLS = {
  unluac: { id: 'unluac', name: 'unluac', usedFor: 'Lua 5.0 to 5.4 bytecode' },
  luajitDecompiler: { id: 'luajit-decompiler-v2', name: 'LuaJIT Decompiler v2', usedFor: 'LuaJIT bytecode (Windows only)' },
  ffdec: { id: 'ffdec', name: 'JPEXS Free Flash Decompiler', usedFor: 'Flash SWF ActionScript' },
  heimdall: { id: 'heimdall', name: 'heimdall', usedFor: 'Ethereum (EVM) bytecode' },
  de4dot: { id: 'de4dot', name: 'de4dot', usedFor: 'deobfuscating .NET assemblies before ILSpy' },
} as const satisfies Record<string, BytecodeTool>;

/** A downloaded copy, else the pinned download for this platform, else why there is none. */
export async function lookupManagedTool(toolbox: Toolbox, tool: BytecodeTool): Promise<Lookup> {
  const manager = toolbox.manager;
  if (!manager) return { found: false, reason: `${tool.name} is downloaded on first use, which is not available here.` };
  const installed = await manager.installed(tool.id);
  if (installed) {
    return {
      found: true,
      tool: { id: tool.id, name: tool.name, path: installed.entry, home: installed.dir, version: installed.version, source: 'downloaded', managed: true },
    };
  }
  const download = manager.downloadInfo(tool.id);
  if (download) return { found: false, reason: `${tool.name} is not downloaded yet.`, download };
  return { found: false, reason: `${tool.name} has no download for ${manager.platform}; it is not available on this system.` };
}

/** Rows for "Manage Tools". */
export function bytecodeToolSpecs(toolbox: Toolbox): { key: string; label: string; usedFor: string; managedId: string; lookup: () => Promise<Lookup> }[] {
  return Object.values(BYTECODE_TOOLS)
    // Only the tools with a download for this platform (LuaJIT Decompiler v2 is Windows-only).
    .filter((t) => toolbox.manager?.downloadInfo(t.id) !== undefined)
    .map((t) => ({ key: t.id, label: t.name, usedFor: t.usedFor, managedId: t.id, lookup: () => lookupManagedTool(toolbox, t) }));
}
