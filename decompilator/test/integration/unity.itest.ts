import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import type { LayeredOutcome } from '../../src/core/pipeline.js';
import { tempDir } from '../helpers/tmp.js';
import { allText, pipeline, readTexts } from './setup.js';

/**
 * Unity IL2CPP with the real, pinned Cpp2IL: two small Windows games from Cpp2IL's own
 * test files (test/fixtures/mobile/unity.sh), opened at their global-metadata.dat as a
 * user would. The metadata layer runs Cpp2IL; "Decompile" then follows the game's
 * assemblies into ILSpy.
 */

const DIR = process.env['DECOMPILATOR_IT_UNITY'] ?? path.join(process.cwd(), 'build', 'unity');
/** Where to copy each game's method-addresses.tsv, for the Ghidra script check in CI. */
const OUT = process.env['DECOMPILATOR_IT_UNITY_OUT'];

const GAMES = [
  {
    name: 'Simple_2019_4_34',
    unity: '2019.4.34f1',
    metadata: /Metadata version: 24 /,
    // The game's script: a row in the address table, then a class in ILSpy's C#.
    method: /^0x[0-9A-F]+\t0x[0-9A-F]+\t\S*\tAssembly-CSharp\tNormalBehaviour\$\$/i,
    own: { dll: 'Assembly-CSharp.dll', code: /class NormalBehaviour\b/ },
  },
  {
    // Unity moved to metadata 31 within 2022.3; which side 2022.3.35 is on is read, not assumed.
    // This game has no scripts of its own: its only game assembly is Unity's build-time __Generated.dll.
    name: 'Simple_2022_3_35',
    unity: '2022.3.35f1',
    metadata: /Metadata version: (29|31) /,
    method: /^0x[0-9A-F]+\t0x[0-9A-F]+\t\S*\tUnityEngine\.CoreModule\tUnityEngine\.MonoBehaviour\$\$/i,
    own: { dll: '__Generated.dll', code: undefined },
  },
];

let dispatcher: Dispatcher;

beforeAll(async () => {
  dispatcher = await pipeline(await tempDir('decompilator-unity-'));
});

function done(r: LayeredOutcome): Extract<LayeredOutcome, { status: 'ok' }> {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}\n  ${r.attempts.map((a) => `${a.handlerId}: ${a.outcome} ${a.reason ?? ''}`).join('\n  ')}`);
  return r;
}

describe('Unity IL2CPP games with Cpp2IL', () => {
  for (const g of GAMES) {
    it(`${g.name}: types, signatures and method addresses, then C# through ILSpy`, async () => {
      const metadata = path.join(DIR, g.name, `${g.name}_Data`, 'il2cpp_data', 'Metadata', 'global-metadata.dat');
      const r = done(await dispatcher.decompileLayers(metadata, { mode: 'follow' }));
      const top = r.layers.nodes[0];
      expect(top?.handler?.id).toBe('mobile-il2cpp');
      expect(top?.status).toBe('ok');
      const out = r.entry.outputDir;
      const index = await fs.readFile(path.join(out, 'index.md'), 'utf8');
      console.log(index);
      expect(index).toContain(`Unity version: ${g.unity} (from ../../globalgamemanagers)`);
      expect(index).toMatch(g.metadata);
      expect(index).toContain('Native code: GameAssembly.dll');

      const tsv = await fs.readFile(path.join(out, 'method-addresses.tsv'), 'utf8');
      if (OUT) {
        await fs.mkdir(OUT, { recursive: true });
        await fs.writeFile(path.join(OUT, `${g.name}.tsv`), tsv, 'utf8');
      }
      const rows = tsv.trim().split('\n');
      expect(rows[0]).toBe('rva\toffset\tlength\tassembly\tname');
      expect(rows.length).toBeGreaterThan(1000);
      expect(rows.some((l) => g.method.test(l))).toBe(true);
      expect(await fs.readFile(path.join(out, 'ghidra', 'ApplyIl2CppNames.java'), 'utf8')).toContain('class ApplyIl2CppNames');

      const csharp = r.layers.nodes.find((n) => n.path === `assemblies/${g.own.dll}`);
      expect(csharp?.status, JSON.stringify(csharp)).toBe('ok');
      expect(csharp?.handler?.id).toBe('dotnet-ilspy');
      if (!g.own.code) return;
      const entry = csharp ? r.entries.get(csharp.id) : undefined;
      if (!entry) throw new Error(`no ILSpy result for ${g.own.dll}`);
      const code = allText(await readTexts(entry.outputDir, /\.cs$/));
      expect(code).toMatch(g.own.code);
      expect(code).toMatch(/\[Address\(RVA = "0x[0-9A-F]+", Offset = "0x[0-9A-F]+"/i);
    });
  }
});
