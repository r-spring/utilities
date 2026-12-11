import type { Toolbox } from '../toolchain/toolbox.js';

export type GhidraAvailability = { ok: true; detail?: string | undefined } | { ok: false; reason: string };

/**
 * Whether a Ghidra session can be opened now, for the AI tools (`available` of
 * src/core/ai/sessionAdapter.ts). It only looks; it never downloads.
 *
 * `downloads`: true where the host may download Ghidra and its JDK after asking (VS
 * Code), false where it never downloads (the MCP server): there only an installed or
 * earlier downloaded Ghidra counts.
 */
export function ghidraAvailable(toolbox: Pick<Toolbox, 'lookupGhidra' | 'lookupJava' | 'ghidraJavaMin'>, downloads: boolean): () => Promise<GhidraAvailability> {
  return async () => {
    const g = await toolbox.lookupGhidra();
    if (!g.found) {
      if (downloads && g.download) return { ok: true, detail: `Ghidra ${g.download.version} is downloaded on first use, after asking` };
      if (g.download) {
        return {
          ok: false,
          reason: `Ghidra is not installed, and this server never downloads tools. Decompile a native program once with Decompilator in VS Code (it downloads Ghidra ${g.download.version} after asking), or install Ghidra and pass its folder with --ghidra.`,
        };
      }
      return { ok: false, reason: g.reason };
    }
    const j = await toolbox.lookupJava(toolbox.ghidraJavaMin(g), true);
    if (!j.found && !(downloads && j.download)) return { ok: false, reason: j.reason };
    const java = j.found ? `${j.tool.name} ${j.tool.version ?? ''}`.trim() : 'a JDK downloaded on first use, after asking';
    return { ok: true, detail: `Ghidra ${g.tool.version ?? '(version unknown)'} (${g.tool.source}) with ${java}` };
  };
}
