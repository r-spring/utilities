import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coreTools } from '../../src/core/ai/index.js';
import { nativeTools } from '../../src/core/ai/nativeTools.js';
import { parseArgs, serverArgs, setupCommand, shellWord } from '../../src/mcp/cli.js';

/** package.json declares the VS Code tools; they must say what the core tools are. */

interface LmTool {
  name: string;
  displayName: string;
  modelDescription: string;
  userDescription?: string;
  inputSchema: unknown;
  when?: string;
  toolReferenceName?: string;
  canBeReferencedInPrompt?: boolean;
}

const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
  contributes: {
    languageModelTools: LmTool[];
    mcpServerDefinitionProviders: { id: string; label: string }[];
    commands: { command: string }[];
    configuration: { properties: Record<string, { default?: unknown; scope?: string }> };
  };
};

describe('package.json languageModelTools', () => {
  const declared = pkg.contributes.languageModelTools;

  // The native function tools are offered when Ghidra sessions are wired in (src/vscode/ai.ts).
  const allTools = () => [...coreTools(), ...nativeTools(true)];

  it('declares every core and native tool, in order, with its description and schema', () => {
    const tools = allTools();
    expect(declared.map((t) => t.name)).toEqual(tools.map((t) => `decompilator_${t.name}`));
    for (const def of tools) {
      const t = declared.find((d) => d.name === `decompilator_${def.name}`);
      expect(t?.displayName, def.name).toBe(def.title);
      expect(t?.modelDescription, def.name).toBe(def.description);
      expect(t?.inputSchema, def.name).toEqual(def.inputSchema);
      expect(t?.userDescription?.length ?? 0, def.name).toBeGreaterThan(10);
    }
  });

  it('hides the tools that run programs in Restricted Mode', () => {
    for (const def of allTools()) {
      const t = declared.find((d) => d.name === `decompilator_${def.name}`);
      expect(t?.when, def.name).toBe(def.runsPrograms ? 'isWorkspaceTrusted' : undefined);
    }
  });

  it('gives a reference name to every tool that can be referenced in a prompt', () => {
    for (const t of declared) if (t.canBeReferencedInPrompt) expect(t.toolReferenceName, t.name).toMatch(/^[A-Za-z][A-Za-z0-9]+$/);
  });

  it('declares the MCP provider, the setup command and the opt-in setting', () => {
    expect(pkg.contributes.mcpServerDefinitionProviders).toEqual([{ id: 'decompilator', label: 'Decompilator' }]);
    expect(pkg.contributes.commands.map((c) => c.command)).toContain('decompilator.copyMcpCommand');
    expect(pkg.contributes.configuration.properties['decompilator.ai.mcpServer']).toMatchObject({ default: false, scope: 'machine' });
  });
});

describe('server command line', () => {
  it('builds arguments that parse back to the same options', () => {
    const args = serverArgs({
      script: '/ext/dist/mcp.js',
      allow: ['/work/a', '/work/b c'],
      toolchain: '/store/toolchain',
      cache: '/store/cache',
      tools: { javaPath: '/jdk', ghidraPath: ' ', sevenZipPath: '/bin/7z' },
      timeoutMinutes: 45,
      cacheMaxMb: 2048,
    });
    expect(args).toEqual([
      '/ext/dist/mcp.js',
      '--allow', '/work/a',
      '--allow', '/work/b c',
      '--toolchain', '/store/toolchain',
      '--cache', '/store/cache',
      '--java', '/jdk',
      '--seven-zip', '/bin/7z',
      '--timeout-minutes', '45',
    ]);
    expect(parseArgs(args.slice(1))).toMatchObject({
      allow: ['/work/a', '/work/b c'],
      toolchain: '/store/toolchain',
      cache: '/store/cache',
      tools: { javaPath: '/jdk', sevenZipPath: '/bin/7z' },
      timeoutMinutes: 45,
      cacheMaxMb: 2048,
    });
  });

  it('quotes only what needs it, the same way for sh, PowerShell and cmd', () => {
    expect(shellWord('/ext/dist/mcp.js')).toBe('/ext/dist/mcp.js');
    expect(shellWord('--allow')).toBe('--allow');
    expect(shellWord('D:\\Work\\My Samples')).toBe('"D:\\Work\\My Samples"');
    expect(shellWord('/opt/a$b')).toBe("'/opt/a$b'");
    expect(shellWord("/opt/it's$")).toBe("'/opt/it'\\''s$'");
  });

  it('writes the Claude Code and Codex lines and the JSON entry', () => {
    const args = ['/ext/dist/mcp.js', '--allow', '/work/my samples'];
    expect(setupCommand('claude', args)).toBe('claude mcp add decompilator -- node /ext/dist/mcp.js --allow "/work/my samples"');
    expect(setupCommand('codex', args)).toBe('codex mcp add decompilator -- node /ext/dist/mcp.js --allow "/work/my samples"');
    expect(JSON.parse(setupCommand('json', args))).toEqual({ mcpServers: { decompilator: { command: 'node', args } } });
  });
});
