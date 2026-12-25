import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultHandlers } from '../src/core/handlers/index.js';
import { MANIFEST } from '../src/core/toolchain/manifest.js';
import { ToolchainManager } from '../src/core/toolchain/manager.js';
import { FACTS, PACKS, RUNTIMES, defaultChoice, describeTools, planInstall, quickChoice, runInstalls, type Job, type SetupTool } from '../src/core/toolchain/setup.js';
import { andList, pageView, resultText, type PageModel } from '../src/core/toolchain/setupView.js';
import { toolRows } from '../src/core/toolchain/status.js';
import { Toolbox, type ToolSettings } from '../src/core/toolchain/toolbox.js';
import { PLATFORMS, type Platform } from '../src/core/toolchain/types.js';
import { fakeJava } from './helpers/tools.js';
import { tempDir } from './helpers/tmp.js';

/** The tools as a computer sees them that has none, apart from what `settings` points at. */
async function toolsOn(platform: Platform, settings: ToolSettings = {}): Promise<SetupTool[]> {
  const manager = new ToolchainManager(path.join(await tempDir(), 'toolchain'), { platform });
  return describeTools(await toolRows(new Toolbox({ manager, settings: () => settings, env: {} })), manager);
}

const read = (file: string): string => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

describe('the tools on the page', () => {
  it('are all of them, each in one place, on every platform', async () => {
    const placed = [...PACKS.flatMap((p) => p.tools), ...RUNTIMES];
    expect(new Set(placed).size).toBe(placed.length);
    const ids = new Set<string>();
    for (const platform of PLATFORMS) {
      for (const t of await toolsOn(platform)) {
        const where = `${t.key} on ${platform}`;
        expect(placed, where).toContain(t.key);
        expect(FACTS[t.key], where).toBeDefined();
        expect(t.state, where).toBe(t.download ? 'missing' : 'unavailable');
        if (t.id) ids.add(t.id);
      }
    }
    // 7zr only unpacks another download and comes along with it.
    expect([...ids, '7zr'].sort()).toEqual(Object.keys(MANIFEST).sort());
  });

  it('are the programs Decompilator asks about before it runs them', () => {
    const asked = createDefaultHandlers().flatMap((h) => h.externalTool?.id ?? []);
    expect(asked.length).toBeGreaterThan(10);
    for (const id of asked) expect(PACKS.some((p) => p.tools.includes(id)), id).toBe(true);
  });

  it('name only settings that exist', () => {
    const { contributes } = JSON.parse(read('package.json')) as { contributes: { configuration: { properties: Record<string, unknown> } } };
    for (const [key, facts] of Object.entries(FACTS)) if (facts.setting) expect(contributes.configuration.properties, key).toHaveProperty([facts.setting]);
  });
});

describe('planInstall', () => {
  const planOf = (tools: SetupTool[], ...keys: string[]): [string, string[]][] => planInstall(tools, new Set(keys)).map((p) => [p.key, p.neededBy]);

  it('brings what a ticked tool needs, and says which tool needs it', async () => {
    const windows = await toolsOn('win32-x64');
    expect(planOf(windows)).toEqual([]);
    expect(planOf(windows, 'jadx', 'cfr')).toEqual([['java', ['JADX', 'CFR']], ['jadx', []], ['cfr', []]]);
    // Ghidra's development kit is a Java too, so one of them is enough.
    expect(planOf(windows, 'jadx', 'ghidra')).toEqual([['jadx', []], ['ghidra', []], ['jdk', ['Ghidra', 'JADX']]]);
    expect(planOf(windows, 'cpp2il')).toEqual([['ilspycmd', ['Cpp2IL']], ['cpp2il', []]]);
    expect(planOf(await toolsOn('darwin-arm64'), 'cpp2il')).toEqual([['ilspycmd', ['Cpp2IL']], ['dotnet', ['ILSpy']], ['cpp2il', []]]);
  });

  it('never downloads what is already on this computer', async () => {
    const javaPath = await fakeJava(path.join(await tempDir(), 'jdk'), '25.0.1', true);
    const tools = await toolsOn('win32-x64', { javaPath });
    expect(tools.filter((t) => t.state === 'yours').map((t) => t.key)).toEqual(['java', 'jdk']);
    expect(planOf(tools, 'java', 'jadx', 'ghidra')).toEqual([['jadx', []], ['ghidra', []]]);
  });
});

describe('what is ticked', () => {
  it('is the recommended set at first, and later only updates, so that "no" stays "no"', async () => {
    const tools = await toolsOn('win32-x64');
    const first = defaultChoice(tools);
    expect(first).toEqual(quickChoice(tools, 'recommended'));
    expect(first.has('jadx')).toBe(true);
    expect(first.has('ghidra')).toBe(false);
    expect(quickChoice(tools, 'everything')).toEqual(new Set(tools.map((t) => t.key).filter((k) => !RUNTIMES.includes(k))));

    const later = tools.map((t): SetupTool => (t.key === 'jadx' ? { ...t, state: 'outdated', sizeOnDisk: 5 } : t.key === 'cfr' ? { ...t, state: 'installed', sizeOnDisk: 5 } : t));
    expect(defaultChoice(later)).toEqual(new Set(['jadx']));
  });
});

describe('runInstalls', () => {
  it('installs a few at a time, and one that fails does not stop the others', async () => {
    const plan = planInstall(await toolsOn('win32-x64'), new Set(['jadx', 'cfr', 'wabt', '7zip']));
    let now = 0;
    let most = 0;
    const seen = new Set<string>();
    const jobs = await runInstalls(
      plan,
      async (id, { onStep }) => {
        most = Math.max(most, ++now);
        onStep?.({ step: 'downloading', received: 1, total: 2 });
        await new Promise((r) => setTimeout(r, 5));
        onStep?.({ step: 'unpacking' });
        now--;
        if (id === 'cfr') throw new Error('no network');
      },
      { signal: new AbortController().signal, parallel: 2, onChange: (j) => [...j.values()].forEach((job) => seen.add(job.state)) },
    );
    expect(most).toBe(2);
    expect(jobs.get('cfr')).toMatchObject({ state: 'failed', error: 'no network' });
    expect([...jobs].filter(([, j]) => j.state === 'done').map(([k]) => k)).toEqual(['java', 'jadx', 'wabt', '7zip']);
    expect([...seen].sort()).toEqual(['done', 'downloading', 'failed', 'unpacking', 'waiting']);
  });

  it('keeps what is installed when it is cancelled, and starts nothing more', async () => {
    const plan = planInstall(await toolsOn('win32-x64'), new Set(['jadx', 'cfr', 'wabt']));
    const stop = new AbortController();
    const started: string[] = [];
    const install = (id: string): Promise<void> => {
      started.push(id);
      if (started.length < 2) return Promise.resolve();
      stop.abort();
      return Promise.reject(new Error('aborted'));
    };
    const jobs = await runInstalls(plan, install, { signal: stop.signal, parallel: 1 });
    expect(started).toHaveLength(2);
    expect([...jobs.values()].map((j) => j.state)).toEqual(['done', 'cancelled', 'cancelled', 'cancelled']);
  });
});

describe('the words on the page', () => {
  const model = (tools: SetupTool[] | undefined, more: Partial<PageModel> = {}): PageModel => ({
    tools,
    chosen: defaultChoice(tools ?? []),
    jobs: new Map(),
    plan: [],
    busy: false,
    ownSettings: new Set(),
    allowRunning: true,
    autoDownload: false,
    folder: '/store/toolchain',
    ...more,
  });
  const job = (state: Job['state'], more: Partial<Job> = {}): Job => ({ state, received: 0, total: 100, ...more });

  it('say what a choice costs, and show the very download that is made', async () => {
    const looking = pageView(model(undefined));
    expect([looking.checking, looking.bar.enabled]).toEqual([true, false]);

    const tools = await toolsOn('win32-x64');
    const v = pageView(model(tools));
    expect(v.quick.map((q) => q.on)).toEqual([true, false, false]);
    expect(v.bar.headline).toMatch(/^\d+ MB to download, about twice that on disk$/);
    expect(v.bar.button).toBe(`Install ${planInstall(tools, defaultChoice(tools)).length} Tools`);
    expect(v.bar.lines).toEqual([expect.stringMatching(/^Java runtime \(\d+ MB\) comes along: JADX, Vineflower and CFR need it\.$/)]);
    const jadx = v.packs[0]?.tools[0];
    const pin = MANIFEST['jadx']?.downloads['win32-x64'];
    expect(jadx?.facts.find((f) => f.label === 'From')?.link).toBe(pin?.url);
    expect(jadx?.facts.find((f) => f.label === 'SHA-256')?.text).toBe(pin?.sha256);

    const one = pageView(model(tools, { chosen: new Set(['wabt']) }));
    expect([one.bar.headline, one.bar.button]).toEqual([expect.stringMatching(/^[\d.]+ MB to download$/), 'Install 1 Tool']);
    const none = pageView(model(tools, { chosen: new Set() }));
    expect([none.bar.headline, none.bar.enabled]).toEqual(['Nothing is ticked', false]);
  });

  it('follow an install, then say what is ready and what went wrong', async () => {
    const tools = await toolsOn('win32-x64');
    const chosen = new Set(['cfr', 'wabt']);
    const plan = planInstall(tools, chosen);
    const during = pageView(model(tools, { chosen, plan, busy: true, jobs: new Map([['java', job('done')], ['cfr', job('downloading', { received: 50 })], ['wabt', job('waiting')]]) }));
    expect(during.bar.headline).toMatch(/^Installing: 1 of 3 tools done, /);
    expect(during.bar.lines[0]).toBe('Now: CFR.');
    expect(during.packs.find((p) => p.id === 'java')?.look).toBe('busy');
    expect(during.packs.flatMap((p) => p.tools).find((t) => t.key === 'cfr')?.badge).toMatch(/^50% of /);
    expect(during.packs.some((p) => p.tickable)).toBe(false);

    const after = pageView(model(tools, { chosen: new Set(['cfr']), jobs: new Map([['java', job('done')], ['cfr', job('failed', { error: 'no network' })], ['wabt', job('done')]]) }));
    expect(after.bar.lines[0]).toBe('2 tools are ready, 1 tool could not be installed.');
    expect(after.packs.find((p) => p.id === 'java')).toMatchObject({ look: 'failed', problems: ['CFR: no network'], tickable: true });
    expect(resultText(new Map([['a', job('done')]]))).toBe('Done: 1 tool is ready.');
    expect(resultText(new Map([['a', job('cancelled')]]))).toBe('Cancelled. Nothing was installed.');
    expect(andList(['a', 'b', 'c'])).toBe('a, b and c');
  });

  it('go back to the file that waited for a tool', async () => {
    const tools = await toolsOn('win32-x64');
    const waits = pageView(model(tools, { chosen: new Set(['jadx']), waitingFile: { name: 'app.apk', ready: false } }));
    expect(waits.notice).toMatch(/^app\.apk needs a tool that is not here yet\. Ticked for it: JADX\./);
    expect(waits.resume).toBe('');
    const ready = pageView(model(tools, { waitingFile: { name: 'app.apk', ready: true } }));
    expect([ready.notice, ready.resume]).toEqual(['', 'Decompile app.apk']);
  });
});

describe('the page itself', () => {
  it('has every element its script looks for, and only sends what the extension handles', () => {
    const html = read('media/tools.html');
    const script = read('media/tools.js');
    const ids = [...script.matchAll(/byId\('(\w+)'\)/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(10);
    for (const id of ids) expect(html, `#${id}`).toContain(`id="${id}"`);

    const host = read('src/vscode/toolsPage.ts');
    const sent = [...script.matchAll(/(?:send|head)\('(\w+)'/g)].map((m) => m[1]);
    for (const type of [...sent, 'own', 'forgetOwn', 'show', 'remove']) expect(host, `message ${type}`).toContain(`case '${type}':`);
  });

  it('can only load its own files', () => {
    const html = read('media/tools.html');
    expect(html).toContain(`content="default-src 'none'; img-src {{source}}; style-src {{source}}; script-src 'nonce-{{nonce}}';"`);
    expect(html).not.toMatch(/https?:/);
    expect(read('media/tools.js')).not.toMatch(/innerHTML|insertAdjacentHTML|eval\(|https?:/);
  });
});
