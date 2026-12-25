import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sessionProvider } from '../src/core/ai/index.js';
import { ghidraAvailable } from '../src/core/native/ghidraAvailable.js';
import { GhidraProjectStore } from '../src/core/native/ghidraProject.js';
import { GhidraSessions, NATIVE_FORMATS } from '../src/core/native/ghidraSession.js';
import type { Lookup, Toolbox } from '../src/core/toolchain/toolbox.js';
import { tempDir, writeFile } from './helpers/tmp.js';

/** The AI tools' native provider over Ghidra sessions (src/core/ai/sessionAdapter.ts + ghidraAvailable). */

const download = { id: 'ghidra', name: 'Ghidra', version: '12.2', size: 569_712_708, host: 'github.com', url: 'https://github.com/x', license: 'Apache-2.0' };
const ghidraFound: Lookup = { found: true, tool: { id: 'ghidra', name: 'Ghidra', path: '/g', version: '12.2', source: 'setting decompilator.ghidra.path', managed: false } };
const jdkFound: Lookup = { found: true, tool: { id: 'java', name: 'Java', path: '/j/bin/java', version: '25.0.1', source: 'PATH', managed: false } };

function toolbox(ghidra: Lookup, java: Lookup = jdkFound): Pick<Toolbox, 'lookupGhidra' | 'lookupJava' | 'ghidraJavaMin'> {
  return { lookupGhidra: () => Promise.resolve(ghidra), lookupJava: () => Promise.resolve(java), ghidraJavaMin: () => 25 };
}

describe('Ghidra for the AI tools', () => {
  it('is available when installed, or downloadable where the host asks first', async () => {
    const installed = await ghidraAvailable(toolbox(ghidraFound), false)();
    expect(installed).toEqual({ ok: true, detail: 'Ghidra 12.2 (setting decompilator.ghidra.path) with Java 25.0.1' });

    const missing: Lookup = { found: false, reason: 'Ghidra was not found.', download };
    const ask = await ghidraAvailable(toolbox(missing), true)();
    expect(ask).toEqual({ ok: true, detail: 'Ghidra 12.2 is downloaded on first use, after asking' });

    // The MCP server never downloads: it says so and how to get Ghidra.
    const never = await ghidraAvailable(toolbox(missing), false)();
    expect(never.ok).toBe(false);
    if (!never.ok) expect(never.reason).toMatch(/never downloads tools.*Decompile a native program once with Decompilator in VS Code.*--ghidra/);

    const wrongSetting: Lookup = { found: false, reason: '"decompilator.ghidra.path" is set to "/nowhere", but no Ghidra installation was found there.' };
    expect(await ghidraAvailable(toolbox(wrongSetting), true)()).toEqual({ ok: false, reason: wrongSetting.reason });

    const noJdk: Lookup = { found: false, reason: 'No JDK 25 was found.' };
    expect(await ghidraAvailable(toolbox(ghidraFound, noJdk), false)()).toEqual({ ok: false, reason: 'No JDK 25 was found.' });
    const jdkDownload: Lookup = { found: false, reason: 'No JDK 25 was found.', download: { ...download, id: 'jdk', name: 'JDK', version: '25' } };
    expect((await ghidraAvailable(toolbox(ghidraFound, jdkDownload), true)()).ok).toBe(true);
    expect((await ghidraAvailable(toolbox(ghidraFound, jdkDownload), false)()).ok).toBe(false);
  });

  it('plugs Ghidra sessions into the AI tools, which refuse a file that is not a native program', async () => {
    const dir = await tempDir('decompilator-native-ai-');
    const sessions = new GhidraSessions({
      toolbox: {} as Toolbox,
      resourcesDir: dir,
      store: new GhidraProjectStore(path.join(dir, 'projects')),
      processTimeoutMs: () => 60_000,
      idleMs: 0,
    });
    const provider = sessionProvider(sessions, { formats: [...NATIVE_FORMATS], available: ghidraAvailable(toolbox(ghidraFound), false) });
    expect(provider.formats).toEqual(expect.arrayContaining(['pe', 'elf', 'macho']));
    expect(provider.canRename).toBe(true);
    const text = await writeFile(dir, 'notes.txt', 'just text\n');
    await expect(provider.open({ path: text, name: 'notes.txt', sha256: '0'.repeat(64) }, {})).rejects.toThrow(/is not a program Ghidra opens here/);
    expect(sessions.stats).toEqual({ analyses: 0, launches: 0 });
    await sessions.dispose();
  });
});
