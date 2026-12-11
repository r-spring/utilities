import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cleanSourcePaths, parseSourceMap, pickPrimarySource, SourceMapError, splitSourceName } from '../src/core/js/sourceMap.js';
import { decodeDataUrl, findEmbeddedMaps, findSourceMappingUrl, locateSourceMaps, resolveMapReference } from '../src/core/js/locate.js';
import { rebuildSources } from '../src/core/js/rebuild.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';

const map = (sources: (string | null)[], sourcesContent?: (string | null)[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 3, sources, ...(sourcesContent ? { sourcesContent } : {}), names: [], mappings: 'AAAA', ...extra });

const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

describe('parseSourceMap', () => {
  it('reads sources with their contents and cleans the names', () => {
    const m = parseSourceMap(map(['webpack:///./src/index.js', 'webpack:///./src/util/math.js'], ['main()', 'export const add = 1;'], { file: 'main.js' }));
    expect(m.file).toBe('main.js');
    expect(m.sources.map((s) => [s.path, s.content])).toEqual([
      ['src/index.js', 'main()'],
      ['src/util/math.js', 'export const add = 1;'],
    ]);
    expect(m.sources[0]?.raw).toBe('webpack:///./src/index.js');
  });

  it('keeps sources without content, marked as such, and honours the ignore list', () => {
    const m = parseSourceMap(map(['a.js', 'node_modules/x/index.js', null], ['a', null], { ignoreList: [1] }));
    expect(m.sources.map((s) => [s.path, s.content, s.ignored])).toEqual([
      ['a.js', 'a', false],
      ['node_modules/x/index.js', undefined, true],
      ['source-3.js', undefined, false],
    ]);
  });

  it('accepts a BOM, the )]}\' prefix and "3" as a string', () => {
    const text = `\uFEFF)]}'\n${JSON.stringify({ version: '3', sources: ['x.ts'], sourcesContent: ['let x = 1;'], mappings: '' })}`;
    expect(parseSourceMap(text).sources[0]?.content).toBe('let x = 1;');
  });

  it('joins sourceRoot to relative names only', () => {
    const m = parseSourceMap(map(['a.ts', 'webpack:///./b.ts', '/abs/c.ts'], ['a', 'b', 'c'], { sourceRoot: 'src/' }));
    expect(m.sources.map((s) => s.raw)).toEqual(['src/a.ts', 'webpack:///./b.ts', '/abs/c.ts']);
  });

  it('reads index maps: embedded sections are used, sections in other files are listed', () => {
    const text = JSON.stringify({
      version: 3,
      sections: [
        { offset: { line: 0, column: 0 }, map: JSON.parse(map(['one.js'], ['1'])) as unknown },
        { offset: { line: 10, column: 0 }, map: { version: 3, sections: [{ offset: { line: 0, column: 0 }, map: JSON.parse(map(['two.js'], ['2'])) as unknown }] } },
        { offset: { line: 20, column: 0 }, url: 'three.js.map' },
      ],
    });
    const m = parseSourceMap(text);
    expect(m.sources.map((s) => s.path)).toEqual(['one.js', 'two.js']);
    expect(m.externalSections).toEqual(['three.js.map']);
  });

  it('refuses what is not a source map, saying why', () => {
    expect(() => parseSourceMap('not json')).toThrow(SourceMapError);
    expect(() => parseSourceMap('{"version":2,"sources":[]}')).toThrow(/version 2 is not supported/);
    expect(() => parseSourceMap('{"version":3}')).toThrow(/no "sources" list/);
    expect(() => parseSourceMap('[1,2]')).toThrow(/not a JSON object/);
    let nested: Record<string, unknown> = JSON.parse(map(['x.js'], ['x'])) as Record<string, unknown>;
    for (let i = 0; i < 12; i++) nested = { version: 3, sections: [{ offset: { line: 0, column: 0 }, map: nested }] };
    expect(() => parseSourceMap(JSON.stringify(nested))).toThrow(/nested more than/);
  });
});

describe('cleaning source names', () => {
  const cases: [string[], string[]][] = [
    [['webpack:///./src/index.js', 'webpack:///webpack/bootstrap'], ['src/index.js', 'webpack/bootstrap.js']],
    // One webpack namespace for the whole build: dropped.
    [['webpack://my-app/./src/a.js', 'webpack://my-app/./node_modules/x/index.js'], ['src/a.js', 'node_modules/x/index.js']],
    // Several namespaces (several libraries): kept apart.
    [['webpack://lib-a/./x.js', 'webpack://lib-b/./x.js'], ['lib-a/x.js', 'lib-b/x.js']],
    [['ng:///AppModule/AppComponent.ngfactory.js'], ['AppModule/AppComponent.ngfactory.js']],
    [['webpack-internal:///./src/a.js', 'turbopack:///[project]/src/page.tsx'], ['src/a.js', '[project]/src/page.tsx']],
    [['file:///C:/work/proj/src/a.ts', 'file:///C:/work/proj/src/b/c.ts'], ['a.ts', 'b/c.ts']],
    [['/home/dev/proj/src/a.ts', '/home/dev/proj/node_modules/lib/i.js'], ['src/a.ts', 'node_modules/lib/i.js']],
    [['C:\\work\\proj\\src\\a.ts'], ['a.ts']],
    [['../../src/index.ts', '../node_modules/react/index.js'], ['src/index.ts', 'node_modules/react/index.js']],
    [['webpack:///./src/App.vue?vue&type=script&lang=js'], ['src/App.vue']],
    [['https://cdn.example.com/static/js/a.js', 'https://cdn.example.com/static/js/b.js'], ['static/js/a.js', 'static/js/b.js']],
    [['', 'webpack:///', 'webpack://_N_E/?1234', 'data:text/plain,x'], ['source-1.js', 'source-2.js', 'source-3.js', 'source-4.js']],
    [['src/%7Bweird%7D/a b.js'], ['src/%7Bweird%7D/a b.js']],
  ];
  for (const [input, expected] of cases) {
    it(input.join(', ') || '(empty)', () => {
      expect(cleanSourcePaths(input)).toEqual(expected);
    });
  }

  it('never keeps "..", an absolute path or a NUL in a cleaned name', () => {
    const hostile = [
      '../../../../../../etc/passwd',
      'src/../../../../etc/shadow',
      '/etc/hosts',
      '\\\\server\\share\\x.js',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      'webpack:///../../../../tmp/x.js',
      'webpack://app/../../../outside.js',
      'file:///etc/passwd',
      'a/\u0000/../../b.js',
    ];
    for (const p of cleanSourcePaths(hostile)) {
      expect(p.split('/')).not.toContain('..');
      expect(p).not.toMatch(/^[\\/]|^[a-zA-Z]:/);
      expect(p.includes('\u0000')).toBe(false);
    }
    expect(splitSourceName('src/../../../../etc/shadow')).toMatchObject({ segments: ['etc', 'shadow'], escapes: 3 });
  });
});

describe('rebuildSources', () => {
  it('writes the tree, keeps traversal attempts inside the folder, and lists files without content', async () => {
    const root = await tempDir();
    const out = path.join(root, 'out', 'sources');
    const m = parseSourceMap(
      map(
        ['webpack:///./src/index.js', 'webpack:///../../../../escape.js', '/etc/passwd', 'webpack:///./src/missing.js', 'webpack:///./src/CON.js', 'webpack:///node_modules/lib/index.js'],
        ['index', 'not outside', 'not the real one', null, 'device name', 'lib'],
      ),
    );
    const r = await rebuildSources([m], out);
    const files = await listFiles(path.join(root, 'out'));
    expect(files).toEqual(['sources/escape.js', 'sources/node_modules/lib/index.js', 'sources/passwd.js', 'sources/src/_CON.js', 'sources/src/index.js']);
    expect(r.missing).toEqual(['src/missing.js']);
    expect(r.primary).toBe('src/index.js');
    expect(await fs.readFile(path.join(out, 'escape.js'), 'utf8')).toBe('not outside');
    // Nothing was written outside the output folder.
    expect(await listFiles(root)).toEqual(files.map((f) => `out/${f}`));
  });

  it('writes a file once when several maps carry it, and keeps different contents apart', async () => {
    const root = await tempDir();
    const a = parseSourceMap(map(['webpack:///webpack/bootstrap', 'webpack:///./src/a.js'], ['runtime', 'A']));
    const b = parseSourceMap(map(['webpack:///webpack/bootstrap', 'webpack:///./src/a.js', 'webpack:///./src/b.js'], ['runtime', 'A changed', null]));
    const c = parseSourceMap(map(['webpack:///./src/b.js'], ['B']));
    const r = await rebuildSources([a, b, c], root);
    expect(await listFiles(root)).toEqual(['src/a (2).js', 'src/a.js', 'src/b.js', 'webpack/bootstrap.js']);
    // b.js has content in the third map, so it is not missing.
    expect(r.missing).toEqual([]);
  });

  it('stops at the file limit and says so', async () => {
    const root = await tempDir();
    const m = parseSourceMap(map(['a.js', 'b.js', 'c.js'], ['a', 'b', 'c']));
    const r = await rebuildSources([m], root, { maxFiles: 2 });
    expect(r.written).toHaveLength(2);
    expect(r.truncated).toBe(true);
  });
});

describe('pickPrimarySource', () => {
  it('prefers the application entry over libraries and the bundler runtime', () => {
    const paths = ['webpack/bootstrap.js', 'node_modules/react/index.js', 'src/components/Button.jsx', 'src/index.js', 'src/styles.css'];
    expect(pickPrimarySource(paths.map((p) => ({ path: p })))).toBe('src/index.js');
    expect(pickPrimarySource([{ path: 'lib/x.js', ignored: true }, { path: 'deep/er/y.ts' }])).toBe('deep/er/y.ts');
    expect(pickPrimarySource([])).toBeUndefined();
  });
});

describe('finding source maps', () => {
  it('finds the trailing sourceMappingURL comment, not one inside a string', () => {
    const code = 'eval("x\\n//# sourceMappingURL=data:application/json;base64,e30=");\nfoo();\n//# sourceMappingURL=app.js.map\n';
    expect(findSourceMappingUrl(code)?.url).toBe('app.js.map');
    expect(findSourceMappingUrl('a{}\n/*# sourceMappingURL=style.css.map */\n')?.url).toBe('style.css.map');
    expect(findSourceMappingUrl('var s = "//# sourceMappingURL=x.map";\n')).toBeUndefined();
    expect(findSourceMappingUrl('f();\n//@ sourceMappingURL=old.map')?.url).toBe('old.map');
  });

  it('decodes data URLs, base64 or percent-encoded', () => {
    expect(decodeDataUrl(`data:application/json;charset=utf-8;base64,${base64('{"a":"ü"}')}`)).toBe('{"a":"ü"}');
    expect(decodeDataUrl('data:application/json,%7B%22a%22%3A1%7D')).toBe('{"a":1}');
    expect(() => decodeDataUrl('http://x')).toThrow();
  });

  it('finds maps embedded in eval strings (webpack eval-source-map)', () => {
    const inner = base64(map(['webpack://app/./src/a.js'], ['A']));
    const code = `eval("a()\\n//# sourceURL=webpack://app/./src/a.js\\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${inner}");`;
    expect(findEmbeddedMaps(code, undefined, 10)).toHaveLength(1);
  });

  it('reads an inline map, a referenced file, the conventional .map, and embedded maps', async () => {
    const root = await tempDir();
    const inline = await writeFile(root, 'inline.js', `x();\n//# sourceMappingURL=data:application/json;base64,${base64(map(['a.js'], ['A']))}\n`);
    expect((await locateSourceMaps(inline, await fs.readFile(inline, 'utf8'))).maps.map((m) => m.how)).toEqual(['inline']);

    await writeFile(root, 'maps/ref.js.map', map(['b.js'], ['B']));
    const ref = await writeFile(root, 'ref.js', 'x();\n//# sourceMappingURL=maps/ref.js.map\n');
    const r = await locateSourceMaps(ref, await fs.readFile(ref, 'utf8'));
    expect(r.maps.map((m) => [m.how, m.origin])).toEqual([['file', 'maps/ref.js.map']]);

    await writeFile(root, 'plain.js.map', map(['c.js'], ['C']));
    const plain = await writeFile(root, 'plain.js', 'x();\n');
    expect((await locateSourceMaps(plain, 'x();\n')).maps.map((m) => m.how)).toEqual(['conventional']);
  });

  it('never reads a map outside the script folder, or a file that is not a map, and names maps on servers', async () => {
    const root = await tempDir();
    const js = path.join(root, 'a', 'b', 'app.js');
    expect(resolveMapReference(js, '../../../../../etc/passwd.map', 3)).toMatchObject({ ok: false });
    expect(resolveMapReference(js, pathToFileURL(path.join(root, '..', '..', 'elsewhere', 'x.map')).href, 3)).toMatchObject({ ok: false });
    // A leading slash means the web server's root: only the name is used, next to the script.
    expect(resolveMapReference(js, '/etc/x.map', 3)).toEqual({ ok: true, file: path.join(root, 'a', 'b', 'x.map') });
    expect(resolveMapReference(js, '../secrets.txt', 3)).toMatchObject({ ok: false, reason: expect.stringMatching(/does not end in \.map/) as unknown });
    expect(resolveMapReference(js, '/static/js/app.js.map', 3)).toEqual({ ok: true, file: path.join(root, 'a', 'b', 'app.js.map') });
    expect(resolveMapReference(js, '../maps/app.js.map', 3)).toEqual({ ok: true, file: path.join(root, 'a', 'maps', 'app.js.map') });

    const file = await writeFile(root, 'site/app.js', 'x();\n//# sourceMappingURL=https://example.com/app.js.map\n');
    const remote = await locateSourceMaps(file, await fs.readFile(file, 'utf8'));
    expect(remote.maps).toEqual([]);
    expect(remote.notes.join(' ')).toMatch(/on a server.*does not download it.*"app\.js\.map"/);
    // Saved next to the file, the same reference is used.
    await writeFile(root, 'site/app.js.map', map(['x.js'], ['X']));
    expect((await locateSourceMaps(file, await fs.readFile(file, 'utf8'))).maps).toHaveLength(1);
  });
});
