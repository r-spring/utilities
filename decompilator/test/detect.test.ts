import { describe, expect, it } from 'vitest';
import { detectBytes } from '../src/core/detect/index.js';
import { classifyZip } from '../src/core/detect/zipFamily.js';
import { pythonVersionFromMagic } from '../src/core/detect/pyc.js';
import type { DetectionReport } from '../src/core/types.js';
import { buildZip, zipOf } from './helpers/zip.js';
import {
  asarFromHeader,
  buildAsar,
  buildElf,
  buildFat,
  buildMachO64,
  buildOle,
  buildPe,
  bytes,
  concat,
  crx3,
  javaClass,
  nsisOverlay,
  pyInstallerCookie,
  withSignature,
} from './helpers/binaries.js';

const ids = (r: DetectionReport): string[] => r.matches.map((m) => m.id);
const top = (r: DetectionReport): string | undefined => r.matches[0]?.id;
const match = (r: DetectionReport, id: string) => {
  const m = r.matches.find((x) => x.id === id);
  if (!m) throw new Error(`no ${id} match; got ${ids(r).join(', ') || 'nothing'}`);
  return m;
};

describe('every match is labelled', () => {
  it('has a label, evidence and a details object', async () => {
    const samples: [Uint8Array, string][] = [
      [javaClass(61), 'A.class'],
      [buildPe(), 'a.exe'],
      [buildElf(), 'a'],
      [zipOf(['a.txt']), 'a.zip'],
      [withSignature(64, 0, bytes(0x1f, 0x8b, 0x08, 0)), 'a.gz'],
    ];
    for (const [b, name] of samples) {
      const r = await detectBytes(b, name);
      expect(r.matches.length).toBeGreaterThan(0);
      for (const m of r.matches) {
        expect(m.label.length).toBeGreaterThan(0);
        expect(m.evidence.length).toBeGreaterThan(0);
        expect(typeof m.details).toBe('object');
        expect(m.confidence).toBeGreaterThan(0);
        expect(m.confidence).toBeLessThanOrEqual(1);
      }
    }
  });

  it('reports an empty file without matches', async () => {
    const r = await detectBytes(new Uint8Array(0), 'empty.bin');
    expect(r.matches).toEqual([]);
    expect(r.notes.join(' ')).toMatch(/empty/);
  });
});

describe('CAFEBABE: Java class versus Mach-O universal', () => {
  it('reads a Java 17 class from the big-endian version at offset 4', async () => {
    const r = await detectBytes(javaClass(61), 'Main.class');
    expect(ids(r)).toEqual(['java-class']);
    expect(match(r, 'java-class').details['javaVersion']).toBe('17');
  });

  it('reads old class versions (Java 1.1 is 45.3)', async () => {
    const r = await detectBytes(javaClass(45, 3), 'Old.class');
    expect(match(r, 'java-class').details['javaVersion']).toBe('1.1');
  });

  it('treats a small architecture count as a universal binary, never both', async () => {
    const r = await detectBytes(buildFat(), 'tool');
    expect(ids(r)).toEqual(['macho-universal']);
    expect(match(r, 'macho-universal').details['architectures']).toEqual(['x86-64', 'ARM64']);
  });

  it('does not call a class file universal even without the .class extension', async () => {
    const r = await detectBytes(javaClass(52), 'blob');
    expect(ids(r)).toEqual(['java-class']);
  });
});

describe('PE', () => {
  it('parses a 64-bit console program', async () => {
    const r = await detectBytes(buildPe({ bits: 64, subsystem: 3 }), 'tool.exe');
    expect(top(r)).toBe('pe');
    const m = match(r, 'pe');
    expect(m.details['architecture']).toBe('x64');
    expect(m.details['bits']).toBe(64);
    expect(m.details['subsystem']).toBe('console');
  });

  it('ranks a .NET assembly above plain PE using the CLR data directory', async () => {
    const r = await detectBytes(buildPe({ bits: 32, dll: true, clr: { flags: 1, runtime: 'v4.0.30319' } }), 'Lib.dll');
    expect(top(r)).toBe('dotnet-assembly');
    expect(ids(r)).toContain('pe');
    const m = match(r, 'dotnet-assembly');
    expect(m.details['runtime']).toBe('v4.0.30319');
    expect(m.details['platform']).toBe('AnyCPU');
    expect(m.label).toContain('DLL');
  });

  it('names a 32-bit-required assembly x86', async () => {
    const r = await detectBytes(buildPe({ bits: 32, clr: { flags: 1 | 2, runtime: 'v2.0.50727' } }), 'a.exe');
    expect(match(r, 'dotnet-assembly').details['platform']).toBe('x86');
  });

  it('spots UPX from section names and warns', async () => {
    const r = await detectBytes(buildPe({ sections: [{ name: 'UPX0' }, { name: 'UPX1', data: 'x' }] }), 'packed.exe');
    expect(match(r, 'pe').details['packer']).toBe('UPX');
    expect(r.warnings.join(' ')).toMatch(/UPX/);
  });

  it('finds an NSIS installer in the overlay', async () => {
    const r = await detectBytes(buildPe({ overlay: nsisOverlay() }), 'setup.exe');
    expect(top(r)).toBe('nsis-installer');
    expect(match(r, 'pe').details['overlaySize']).toBeGreaterThan(0);
  });

  it('finds an Inno Setup installer in the overlay', async () => {
    const r = await detectBytes(buildPe({ overlay: concat('Inno Setup Setup Data (6.2.0)', new Uint8Array(64)) }), 'setup.exe');
    expect(top(r)).toBe('inno-installer');
    expect(match(r, 'inno-installer').details['version']).toBe('6.2.0');
  });

  it('finds a 7-Zip self-extractor', async () => {
    const r = await detectBytes(buildPe({ overlay: concat(bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4), new Uint8Array(32)) }), 'sfx.exe');
    expect(match(r, '7z').details['appendedTo']).toBe('pe');
  });

  it('finds PyInstaller by its cookie, whatever the file is called', async () => {
    const r = await detectBytes(buildPe({ overlay: concat(new Uint8Array(100), pyInstallerCookie(311, 'python311.dll')) }), 'payload.bin');
    const m = match(r, 'pyinstaller');
    expect(m.details['pythonVersion']).toBe('3.11');
    expect(m.details['pythonLibrary']).toBe('python311.dll');
  });

  it('finds a ZIP appended to a program with offsets relative to the archive', async () => {
    const stub = buildPe();
    const r = await detectBytes(zipOf(['readme.txt', 'app/main.py'], { prefix: stub, relativeOffsets: true }), 'sfx.exe');
    expect(match(r, 'zip').details['appendedTo']).toBe('pe');
    expect(match(r, 'zip').details['offset']).toBe(stub.length);
  });

  it('finds a ZIP appended to a program with offsets adjusted to the file', async () => {
    const stub = buildPe();
    const r = await detectBytes(zipOf(['readme.txt'], { prefix: stub }), 'sfx.exe');
    expect(match(r, 'zip').details['appendedTo']).toBe('pe');
    expect(match(r, 'zip').details['offset']).toBe(stub.length);
  });

  it('reports MZ without a PE header as DOS', async () => {
    const r = await detectBytes(withSignature(128, 0, 'MZ'), 'old.com');
    expect(ids(r)).toEqual(['mz']);
  });
});

describe('ELF and Mach-O', () => {
  it('parses a 64-bit x86-64 ELF executable', async () => {
    const r = await detectBytes(buildElf({ sections: [{ name: '.text', data: 'code' }] }), 'app');
    const m = match(r, 'elf');
    expect(m.details['architecture']).toBe('x86-64');
    expect(m.details['bits']).toBe(64);
    expect(m.details['type']).toBe('executable');
  });

  it('parses a big-endian 32-bit MIPS ELF', async () => {
    const r = await detectBytes(buildElf({ bits: 32, bigEndian: true, machine: 0x08, type: 3 }), 'libx.so');
    const m = match(r, 'elf');
    expect(m.details['architecture']).toBe('MIPS');
    expect(m.details['endianness']).toBe('big');
    expect(m.details['type']).toBe('shared library');
  });

  it('recognises Go and Rust ELF binaries from sections', async () => {
    const go = await detectBytes(buildElf({ sections: [{ name: '.gopclntab', data: 'x' }] }), 'gobin');
    expect(match(go, 'elf').details['language']).toBe('Go');
    const rust = await detectBytes(buildElf({ sections: [{ name: '.comment', data: 'GCC: 12\u0000rustc version 1.80.0\u0000' }] }), 'rustbin');
    expect(match(rust, 'elf').details['language']).toBe('Rust');
  });

  it('finds PyInstaller in an ELF tail', async () => {
    const r = await detectBytes(concat(buildElf(), pyInstallerCookie()), 'bundle');
    expect(match(r, 'pyinstaller').details['pythonVersion']).toBe('3.12');
  });

  it('parses Mach-O, the language from section names and FairPlay encryption', async () => {
    const r = await detectBytes(buildMachO64({ sections: ['__text', '__swift5_types'], encrypted: true }), 'App');
    const m = match(r, 'macho');
    expect(m.details['architecture']).toBe('ARM64');
    expect(m.details['language']).toBe('Swift');
    expect(m.details['encrypted']).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/encrypted/);
  });
});

describe('OLE compound files', () => {
  it('calls it MSI from the root CLSID', async () => {
    const r = await detectBytes(buildOle('{000C1084-0000-0000-C000-000000000046}', ['SummaryInformation']), 'setup.msi');
    expect(ids(r)).toEqual(['msi']);
    expect(match(r, 'msi').details['kind']).toBe('installer');
  });

  it('calls it MSI from table stream names when the CLSID is missing', async () => {
    const r = await detectBytes(buildOle('{00000000-0000-0000-0000-000000000000}', ['䡀㼿䕷']), 'x.bin');
    expect(ids(r)).toEqual(['msi']);
  });

  it('keeps an old Word document as an OLE document, never MSI', async () => {
    const r = await detectBytes(buildOle('{00020906-0000-0000-C000-000000000046}', ['WordDocument', '1Table']), 'letter.msi');
    expect(ids(r)).toEqual(['ole-document']);
    expect(match(r, 'ole-document').label).toMatch(/Word/);
  });
});

describe('ZIP family by content', () => {
  const cases: [string, string[], string][] = [
    ['android-apk', ['AndroidManifest.xml', 'classes.dex', 'resources.arsc'], 'app.apk'],
    ['android-aab', ['BundleConfig.pb', 'base/manifest/AndroidManifest.xml', 'base/dex/classes.dex'], 'app.aab'],
    ['java-jar', ['META-INF/MANIFEST.MF', 'com/example/Main.class'], 'lib.jar'],
    ['java-war', ['WEB-INF/web.xml', 'WEB-INF/classes/A.class'], 'site.war'],
    ['vsix', ['extension.vsixmanifest', '[Content_Types].xml', 'extension/package.json'], 'ext.vsix'],
    ['xpi', ['manifest.json', 'META-INF/mozilla.rsa', 'background.js'], 'addon.xpi'],
    ['webextension', ['manifest.json', 'background.js'], 'ext.zip'],
    ['msix', ['AppxManifest.xml', 'AppxBlockMap.xml', '[Content_Types].xml'], 'app.msix'],
    ['ipa', ['Payload/App.app/Info.plist', 'Payload/App.app/App'], 'app.ipa'],
    ['nuget', ['Example.nuspec', 'lib/net8.0/Example.dll'], 'example.1.0.0.nupkg'],
    ['ooxml', ['[Content_Types].xml', 'word/document.xml'], 'report.docx'],
    ['python-wheel', ['pkg/__init__.py', 'pkg-1.0.dist-info/WHEEL', 'pkg-1.0.dist-info/METADATA'], 'pkg-1.0-py3-none-any.whl'],
    ['zip', ['a.txt', 'b/c.txt'], 'files.zip'],
  ];
  for (const [id, names, file] of cases) {
    it(`${id}: ${file}`, async () => {
      const r = await detectBytes(zipOf(names), file);
      expect(top(r)).toBe(id);
    });
  }

  it('uses content, not the extension', async () => {
    expect(top(await detectBytes(zipOf(['META-INF/MANIFEST.MF', 'A.class']), 'download.zip'))).toBe('java-jar');
    expect(top(await detectBytes(zipOf(['notes.txt']), 'fake.apk'))).toBe('zip');
  });

  it('uses the extension only to break ties', () => {
    // A WAR also contains .class files (a JAR rule hit); a .jar name does not outrank the WAR evidence.
    expect(classifyZip(['WEB-INF/classes/A.class', 'WEB-INF/web.xml'], '.jar').id).toBe('java-war');
    // manifest.json + a Mozilla signature is an XPI; a .crx name cannot turn it into a zipped WebExtension.
    expect(classifyZip(['manifest.json', 'META-INF/mozilla.rsa'], '.crx').id).toBe('xpi');
    // With equally strong evidence the extension decides.
    const both = ['AndroidManifest.xml', 'classes.dex', 'extension.vsixmanifest'];
    expect(classifyZip(both, '.vsix').id).toBe('vsix');
    expect(classifyZip(both, '.apk').id).toBe('android-apk');
  });

  it('detects the ZIP inside a CRX but ranks the CRX first', async () => {
    const r = await detectBytes(crx3(zipOf(['manifest.json', 'bg.js'], { relativeOffsets: true })), 'ext.crx');
    expect(top(r)).toBe('crx');
    expect(match(r, 'webextension').confidence).toBeLessThan(match(r, 'crx').confidence);
  });

  it('flags a differential CRX update', async () => {
    const r = await detectBytes(withSignature(64, 0, 'CrOD'), 'update.crx');
    expect(top(r)).toBe('crx-diff');
    expect(r.warnings.join(' ')).toMatch(/differential/);
  });

  it('reports the entry count and encryption', async () => {
    const r = await detectBytes(buildZip([{ name: 'secret.txt', data: 'x', flags: 1 }, { name: 'b.txt', data: 'y' }]), 'a.zip');
    const m = match(r, 'zip');
    expect(m.details['entries']).toBe(2);
    expect(m.details['encrypted']).toBe(true);
  });
});

describe('magic numbers', () => {
  const pad = (b: Uint8Array, size = 1024): Uint8Array => concat(b, new Uint8Array(Math.max(0, size - b.length)));
  const cases: [string, Uint8Array, string][] = [
    ['bzip2', pad(concat('BZh9', bytes(0x31, 0x41, 0x59, 0x26, 0x53, 0x59))), 'a.bz2'],
    ['xz', pad(bytes(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)), 'a.xz'],
    ['zstd', pad(bytes(0x28, 0xb5, 0x2f, 0xfd)), 'a.zst'],
    ['7z', pad(bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4)), 'a.7z'],
    ['rar', pad(bytes(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00)), 'a.rar'],
    ['rar', pad(bytes(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00)), 'old.rar'],
    ['rpm', pad(bytes(0xed, 0xab, 0xee, 0xdb, 3, 0)), 'a.rpm'],
    ['deb', pad(concat('!<arch>\ndebian-binary   ')), 'a.deb'],
    ['ar', pad(concat('!<arch>\nfoo.o/          ')), 'libfoo.a'],
    ['cpio', pad(concat('070701')), 'a.cpio'],
    ['sqlite', pad(concat('SQLite format 3\u0000')), 'a.db'],
    ['dex', pad(concat('dex\n035\u0000')), 'classes.dex'],
    ['wasm', pad(bytes(0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0)), 'a.wasm'],
    ['lua-bytecode', pad(concat('\u001bLua', bytes(0x54))), 'a.luac'],
    ['luajit-bytecode', pad(concat('\u001bLJ', bytes(2))), 'a.ljbc'],
    ['hermes-bytecode', pad(concat(bytes(0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f), bytes(96, 0, 0, 0))), 'index.android.bundle'],
    ['swf', pad(concat('FWS', bytes(10))), 'movie.swf'],
    ['llvm-bitcode', pad(bytes(0x42, 0x43, 0xc0, 0xde)), 'a.bc'],
    ['unity-bundle', pad(concat('UnityFS\u0000', bytes(0, 0, 0, 8), '5.x.x\u00002022.3.1f1\u0000')), 'data.unity3d'],
  ];
  for (const [id, b, name] of cases) {
    it(`${id}: ${name}`, async () => {
      expect(top(await detectBytes(b, name))).toBe(id);
    });
  }

  it('gzip, with the original name and a tar hint', async () => {
    const r = await detectBytes(pad(concat(bytes(0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 3), 'data.tar\u0000')), 'x.gz');
    const m = match(r, 'gzip');
    expect(m.details['originalName']).toBe('data.tar');
    expect(m.label).toMatch(/tar/);
  });

  it('tar by "ustar" at offset 257', async () => {
    expect(top(await detectBytes(withSignature(1024, 257, 'ustar\u000000'), 'a.bin'))).toBe('tar');
  });

  it('cab with a plausible header', async () => {
    const b = Buffer.alloc(256);
    b.write('MSCF', 0, 'latin1');
    b.writeUInt32LE(256, 8);
    b[24] = 3;
    b[25] = 1;
    expect(top(await detectBytes(new Uint8Array(b), 'a.cab'))).toBe('cab');
  });

  it('SquashFS and ISO 9660', async () => {
    const sq = Buffer.alloc(256);
    sq.write('hsqs', 0, 'latin1');
    sq.writeUInt16LE(4, 28);
    expect(top(await detectBytes(new Uint8Array(sq), 'rootfs.img'))).toBe('squashfs');
    expect(top(await detectBytes(withSignature(0x9000, 0x8001, 'CD001'), 'disc.iso'))).toBe('iso9660');
  });

  it('pyc with the Python version from the magic table', async () => {
    const b = Buffer.alloc(32);
    b.writeUInt16LE(3495, 0);
    b[2] = 0x0d;
    b[3] = 0x0a;
    const r = await detectBytes(new Uint8Array(b), 'mod.cpython-311.pyc');
    expect(match(r, 'pyc').details['pythonVersion']).toBe('3.11');
    expect(pythonVersionFromMagic(62211)).toBe('2.7');
    expect(pythonVersionFromMagic(3531)).toBe('3.12');
    expect(pythonVersionFromMagic(1)).toBeUndefined();
  });

  it('asar by its pickle header and JSON file table', async () => {
    expect(top(await detectBytes(buildAsar({ 'package.json': '{}' }), 'app.asar'))).toBe('asar');
    expect(top(await detectBytes(asarFromHeader({ files: {} }, new Uint8Array(0)), 'renamed.bin'))).toBe('asar');
  });
});

describe('JavaScript', () => {
  const js = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));

  it('plain', async () => {
    expect(top(await detectBytes(js('function add(a, b) {\n  return a + b;\n}\n'), 'add.js'))).toBe('javascript');
  });

  it('minified', async () => {
    const line = Array.from({ length: 400 }, (_, i) => `var a${i}=function(b){return b*${i}};`).join('');
    expect(top(await detectBytes(js(line), 'app.min.js'))).toBe('javascript-minified');
  });

  it('bundle, naming the bundler', async () => {
    const r = await detectBytes(js('(()=>{var __webpack_modules__={};function __webpack_require__(id){}\n})();\n'), 'main.js');
    expect(top(r)).toBe('javascript-bundle');
    expect(match(r, 'javascript-bundle').details['bundler']).toBe('webpack');
  });

  it('obfuscated', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `var _0x${(0x1a2b + i).toString(16)} = ${i};`).join('\n');
    expect(top(await detectBytes(js(names), 'obf.cjs'))).toBe('javascript-obfuscated');
  });

  it('notes a source map', async () => {
    const r = await detectBytes(js('console.log(1);\n//# sourceMappingURL=app.js.map\n'), 'app.mjs');
    expect(match(r, 'javascript').details['sourceMap']).toBe('app.js.map');
  });

  it('ignores binary content with a .js name', async () => {
    expect(ids(await detectBytes(new Uint8Array(64), 'x.js'))).toEqual([]);
  });
});
