import { describe, expect, it } from 'vitest';
import { nativeProvider } from '../src/core/native/aiProvider.js';
import type { NativeFunction, NativeSession, NativeSessions, ProgramInfo } from '../src/core/native/session.js';
import type { Lookup } from '../src/core/toolchain/toolbox.js';

/** The AI tools' provider over the native session API, with a fake session. */

const fn = (address: string, fullName: string, extra: Partial<NativeFunction> = {}): NativeFunction => ({
  address,
  name: fullName.split('::').pop() ?? fullName,
  fullName,
  namespace: fullName.split('::').slice(0, -1),
  size: 16,
  signature: '',
  thunk: false,
  nameSource: 'imported',
  file: `functions/${address}.c`,
  ...extra,
});

function fakeSession(sha256 = 'a'.repeat(64)): NativeSession & { closed: number; listed: number } {
  const names = new Map<string, string>();
  const all = [fn('00401000', 'main', { signature: 'int main(int argc, char **argv)' }), fn('00401100', 'Circle::area'), fn('00401200', 'FUN_00401200', { nameSource: 'default' })];
  const current = (): NativeFunction[] => all.map((f) => (names.has(f.address) ? { ...f, name: names.get(f.address) as string, fullName: names.get(f.address) as string } : f));
  const find = (t: string): NativeFunction => {
    const f = current().find((x) => x.fullName === t || x.name === t || x.address === t);
    if (!f) throw new Error(`no function ${t}`);
    return f;
  };
  const info: ProgramInfo = {
    sha256,
    name: 'hello',
    format: 'Executable and Linking Format (ELF)',
    language: 'x86:LE:64:default',
    compiler: 'gcc',
    imageBase: '00100000',
    entryPoints: ['00401000'],
    functionCount: 3,
    primary: '00401000',
    analysedNow: false,
    notes: ['DWARF debug information'],
    tool: { name: 'Ghidra', version: '12.2' },
  };
  const s = {
    info,
    open: true,
    closed: 0,
    listed: 0,
    listFunctions: () => {
      s.listed++;
      return Promise.resolve(current());
    },
    decompileFunction: (t: string) => {
      const f = find(t);
      return Promise.resolve(
        f.nameSource === 'default'
          ? { function: f, status: 'timeout' as const, error: 'timed out after 60 s', durationMs: 60_000 }
          : { function: f, status: 'ok' as const, code: `int ${f.name}(void) { return 0; }`, durationMs: 5 },
      );
    },
    xrefs: (t: string) => {
      const f = find(t);
      return Promise.resolve({
        function: { address: f.address, fullName: f.fullName },
        callers: f.fullName === 'Circle::area' ? [{ address: '00401000', fullName: 'main' }] : [],
        callees: f.fullName === 'main' ? [{ address: '00401100', fullName: 'Circle::area' }] : [],
        references: [],
      });
    },
    strings: (q: { contains?: string | undefined; offset?: number | undefined; limit?: number | undefined } = {}) => {
      const items = [{ address: '00402000', value: 'CHECKSUM(%s)', type: 'string' }].filter((x) => !q.contains || x.value.includes(q.contains));
      return Promise.resolve({ total: items.length, items });
    },
    rename: (t: string, newName: string) => {
      names.set(find(t).address, newName);
      return Promise.resolve(find(newName));
    },
    close: () => {
      s.closed++;
      return Promise.resolve();
    },
  };
  return s;
}

const found = (version: string): Lookup => ({ found: true, tool: { id: 'x', name: 'Java', path: '/x', version, source: 'PATH', managed: false } });
const ghidraFound: Lookup = { found: true, tool: { id: 'ghidra', name: 'Ghidra', path: '/g', version: '12.2', source: 'setting', managed: false } };

function toolbox(ghidra: Lookup, java: Lookup = found('25')) {
  return {
    lookupGhidra: () => Promise.resolve(ghidra),
    lookupJava: () => Promise.resolve(java),
    ghidraJavaMin: () => 25,
  };
}

function sessions(s: NativeSession): NativeSessions & { opened: string[] } {
  const opened: string[] = [];
  return {
    opened,
    open: (p: string) => {
      opened.push(p);
      return Promise.resolve(s);
    },
    find: () => undefined,
    list: () => [],
    closeAll: () => Promise.resolve(),
  };
}

describe('the AI tools over native sessions', () => {
  it('says why it is not available, without downloading', async () => {
    const p = nativeProvider(sessions(fakeSession()), toolbox({ found: false, reason: 'Ghidra is not installed.' }));
    expect(await p.available()).toEqual({ ok: false, reason: 'Ghidra is not installed.' });
    const noJava = nativeProvider(sessions(fakeSession()), toolbox(ghidraFound, { found: false, reason: 'No JDK 25.' }));
    expect(await noJava.available()).toEqual({ ok: false, reason: 'No JDK 25.' });
    const ok = await nativeProvider(sessions(fakeSession()), toolbox(ghidraFound)).available();
    expect(ok.ok).toBe(true);
    expect(p.formats).toEqual(expect.arrayContaining(['pe', 'elf', 'macho']));
    expect(p.canRename).toBe(true);
  });

  it('lists, pages, decompiles, follows calls, finds strings and renames', async () => {
    const fake = fakeSession();
    const all = sessions(fake);
    const p = nativeProvider(all, toolbox(ghidraFound));
    const s = await p.open({ path: '/chosen/hello', name: 'hello', sha256: 'a'.repeat(64) }, {});
    expect(all.opened).toEqual(['/chosen/hello']);

    expect((await s.info()).main).toBe('00401000');
    const first = await s.listFunctions({ offset: 0, limit: 2 });
    expect(first.total).toBe(3);
    expect(first.items.map((f) => f.name)).toEqual(['main', 'Circle::area']);
    expect((await s.listFunctions({ filter: 'circle', offset: 0, limit: 10 })).items.map((f) => f.address)).toEqual(['00401100']);
    expect(fake.listed).toBe(1);

    const main = await s.decompileFunction('main');
    expect(main.code).toContain('int main(void)');
    expect(main.warnings).toEqual([]);
    const slow = await s.decompileFunction('FUN_00401200');
    expect(slow.warnings[0]).toMatch(/^timeout: timed out/);

    expect(await s.callees('main')).toEqual([{ name: 'Circle::area', address: '00401100' }]);
    expect(await s.callers('Circle::area')).toEqual([{ name: 'main', address: '00401000' }]);
    expect((await s.strings({ filter: 'CHECK', offset: 0, limit: 10 })).items).toEqual([{ address: '00402000', value: 'CHECKSUM(%s)' }]);

    const renamed = await s.rename?.('FUN_00401200', 'parse_header');
    expect(renamed?.name).toBe('parse_header');
    expect((await s.listFunctions({ filter: 'parse', offset: 0, limit: 10 })).total).toBe(1);
    expect(fake.listed).toBe(2);

    await s.close();
    expect(fake.closed).toBe(1);
  });

  it('refuses a file that changed between hashing and opening', async () => {
    const p = nativeProvider(sessions(fakeSession('b'.repeat(64))), toolbox(ghidraFound));
    await expect(p.open({ path: '/chosen/hello', name: 'hello', sha256: 'a'.repeat(64) }, {})).rejects.toThrow(/changed while it was being opened/);
  });
});
