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

const GAMES = [
  { name: 'Simple_2019_4_34', unity: '2019.4.34f1', metadata: /Metadata version: 24 / },
  // Unity moved to metadata 31 within 2022.3; which side 2022.3.35 is on is read, not assumed.
  { name: 'Simple_2022_3_35', unity: '2022.3.35f1', metadata: /Metadata version: (29|31) / },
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
      const rows = tsv.trim().split('\n');
      expect(rows[0]).toBe('rva\toffset\tlength\tassembly\tname');
      expect(rows.length).toBeGreaterThan(1000);
      expect(rows.some((l) => /^0x[0-9A-F]+\t0x[0-9A-F]+\t\S*\tAssembly-CSharp\tNormalBehaviour\$\$/i.test(l))).toBe(true);
      expect(await fs.readFile(path.join(out, 'ghidra', 'ApplyIl2CppNames.java'), 'utf8')).toContain('class ApplyIl2CppNames');

      const csharp = r.layers.nodes.find((n) => n.path === 'assemblies/Assembly-CSharp.dll');
      expect(csharp?.status, JSON.stringify(csharp)).toBe('ok');
      expect(csharp?.handler?.id).toBe('dotnet-ilspy');
      const entry = csharp ? r.entries.get(csharp.id) : undefined;
      if (!entry) throw new Error('no ILSpy result for Assembly-CSharp.dll');
      const code = allText(await readTexts(entry.outputDir, /\.cs$/));
      expect(code).toMatch(/class NormalBehaviour\b/);
      expect(code).toMatch(/\[Address\(RVA = "0x[0-9A-F]+", Offset = "0x[0-9A-F]+"/i);
    });
  }
});
