import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import type { CacheEntry } from '../../src/core/cache.js';
import { pycdcQuality, readPycHeader, versionText, type Quality } from '../../src/core/python/pyc.js';
import { detectFile } from '../../src/core/detect/index.js';
import { tempDir } from '../helpers/tmp.js';
import { exists, logger, ok, pipeline } from './setup.js';

/**
 * Real Python programs (built by test/fixtures/python/build.sh with the Python and
 * packagers of the CI job) through the dispatcher, with pycdc downloaded from its pin.
 * Every name of the fixture must come back: as source where pycdc can, else in the
 * disassembly. Which one is printed, and written to the job summary. Each part is
 * tested when the job built it.
 */

const FIXTURES = process.env['DECOMPILATOR_IT_PY_FIXTURES'] ?? path.join(process.cwd(), 'build', 'pyfixtures');
const EXE = process.platform === 'win32' ? '.exe' : '';

let root: string;
let dispatcher: Dispatcher;
let pyVersion = '';
let pyinstallerVersion = '';
let encrypted = false;

beforeAll(async () => {
  root = await tempDir('decompilator-py-it-');
  dispatcher = await pipeline(root);
  pyVersion = (await fs.readFile(path.join(FIXTURES, 'python-version.txt'), 'utf8')).trim();
  pyinstallerVersion = (await fs.readFile(path.join(FIXTURES, 'pyinstaller-version.txt'), 'utf8').catch(() => 'none')).trim();
  encrypted = await exists(path.join(FIXTURES, 'encrypted'));
  logger.info(`fixtures: Python ${pyVersion}, PyInstaller ${pyinstallerVersion}${encrypted ? ', encrypted' : ''}`);
});

const NAMES: Record<string, string[]> = {
  main: ['ShoppingCart', 'add_item', 'total_quantity', 'checkout_banner', 'main'],
  'inventory/__init__': ['Inventory', 'restock_all', 'low_stock'],
  'inventory/pricing': ['PriceBook', 'add_price', 'discounted_price'],
};

const report: string[] = [];

function quality(): Quality {
  const [major, minor] = pyVersion.split('.').map(Number);
  return pycdcQuality({ major: major ?? 0, minor: minor ?? 0 }).quality;
}

/**
 * Each name must come back: as source (a def or class in pycdc's output), else in the
 * disassembly (pycdas), and which one is reported. Where pycdc is good (Python 3.8 and
 * older), the entry script must be source throughout. Where pycdc cannot read the
 * version at all (3.14), the .py file must be the outline, say so, and hold every name.
 */
async function expectNames(entry: CacheEntry, label: string, stem: string, outStem = stem, requireSource = false): Promise<void> {
  const source = await fs.readFile(path.join(entry.outputDir, ...`${outStem}.py`.split('/')), 'utf8');
  const disPath = path.join(entry.outputDir, ...`${outStem}.dis.txt`.split('/'));
  const dis = (await exists(disPath)) ? await fs.readFile(disPath, 'utf8') : '';
  const q = quality();
  // pycdc wrote nothing: the .py file is an outline, not source.
  const outline = /^# Outline/.test(source);
  if (q === 'none') {
    expect(outline, `${outStem}.py is an outline`).toBe(true);
    expect(source).toMatch(/pycdc cannot read Python \d+\.\d+ bytecode yet/);
  } else {
    expect(dis, `${outStem}.dis.txt from pycdas`).not.toBe('');
    if (requireSource) expect(outline, `${outStem}.py is pycdc output`).toBe(false);
  }
  // Code lines, and the outline Decompilator adds in comments where pycdc stopped early.
  const lines = source.split(/\r?\n/);
  const code = lines.filter((l) => !/^\s*#/.test(l)).join('\n');
  const comments = lines.filter((l) => /^\s*#/.test(l)).join('\n');
  const where: string[] = [];
  for (const name of NAMES[stem] ?? []) {
    const def = new RegExp(`\\b(?:def|class)\\s+${name}\\b`);
    const defined = def.test(source);
    const inSource = !outline && def.test(code);
    const inDis = new RegExp(`\\b${name}\\b`).test(dis);
    const outlined = outline ? defined : def.test(comments);
    where.push(`${name}: ${inSource ? 'source' : outlined ? `outline${inDis ? ' and disassembly' : ''}` : inDis ? 'disassembly' : 'MISSING'}`);
    if (requireSource) expect(inSource, `${name} in ${outStem}.py`).toBe(true);
    else if (q === 'none') expect(defined, `${name} in the outline ${outStem}.py`).toBe(true);
    else expect(inSource || inDis, `${name} in ${outStem}.py or ${outStem}.dis.txt`).toBe(true);
  }
  const incomplete = (source.match(/# WARNING: Decompyle incomplete/g) ?? []).length;
  const kind = outline ? (q === 'none' ? 'outline, version not supported by pycdc' : 'outline, pycdc failed on this file') : 'pycdc source';
  const line = `${label} ${outStem}.py (Python ${pyVersion}, ${kind}): ${where.join(', ')}; ${incomplete} incomplete marker(s)`;
  logger.info(line);
  report.push(line);
}
async function writeReport(): Promise<void> {
  const file = process.env['GITHUB_STEP_SUMMARY'];
  if (!file || report.length === 0) return;
  await fs.appendFile(file, `### Python ${pyVersion}, PyInstaller ${pyinstallerVersion}, ${process.platform}\n\n${report.map((l) => `- ${l}`).join('\n')}\n\n`);
  report.length = 0;
}

async function expectPyInstaller(entry: CacheEntry, label: string, layout: RegExp): Promise<void> {
  expect(entry.handlerId).toBe('python-pyinstaller');
  expect(entry.record.primary).toBe('main.py');
  const summary = await fs.readFile(path.join(entry.outputDir, '_summary.md'), 'utf8');
  expect(summary).toContain(`Python ${pyVersion}`);
  expect(summary).toMatch(layout);
  const header = readPycHeader(new Uint8Array(await fs.readFile(path.join(entry.outputDir, '_bytecode', 'main.pyc'))));
  expect(header?.version && versionText(header.version)).toBe(pyVersion);
  await expectNames(entry, label, 'main', 'main', quality() === 'good');
  await expectNames(entry, label, 'inventory/__init__');
  await expectNames(entry, label, 'inventory/pricing');
  expect(summary).not.toMatch(/Could not unpack|Skipped "/);
  // The standard library stays bytecode.
  expect(summary).toMatch(/\d+ standard-library module\(s\) kept as bytecode only/);
}

/** Skips the test when this job did not build the fixture. */
async function fixture(ctx: { skip: () => void }, ...parts: string[]): Promise<string> {
  const p = path.join(FIXTURES, ...parts);
  if (!(await exists(p))) ctx.skip();
  return p;
}

describe('PyInstaller', () => {
  it('one-file program', async (ctx) => {
    const entry = ok(await dispatcher.decompile(await fixture(ctx, 'onefile', `pyfixture${EXE}`)));
    await expectPyInstaller(entry, encrypted ? 'one-file, encrypted' : 'one-file', /One-file build/);
    if (encrypted) {
      const summary = await fs.readFile(path.join(entry.outputDir, '_summary.md'), 'utf8');
      expect(summary).toMatch(/modules were encrypted \(PyInstaller --key, AES-128 (CTR|CFB)\); the key was in the archive/);
    }
    await writeReport();
  });

  it('one-folder program', async (ctx) => {
    const entry = ok(await dispatcher.decompile(await fixture(ctx, 'onedir', 'pyfixture', `pyfixture${EXE}`)));
    await expectPyInstaller(entry, 'one-folder', /One-folder build/);
    await writeReport();
  });

  it('macOS .app bundle', async (ctx) => {
    const entry = ok(await dispatcher.decompile(await fixture(ctx, 'app', 'pyfixture.app', 'Contents', 'MacOS', 'pyfixture')));
    await expectPyInstaller(entry, '.app bundle', /One-folder build/);
    await writeReport();
  });
});

describe('Python bytecode', () => {
  it('a single .pyc', async (ctx) => {
    const entry = ok(await dispatcher.decompile(await fixture(ctx, 'pricing.pyc')));
    expect(entry.handlerId).toBe('python-pycdc');
    expect(entry.record.primary).toBe('pricing.py');
    await expectNames(entry, '.pyc', 'inventory/pricing', 'pricing');
    await writeReport();
  });

  it('a zip application of bytecode', async (ctx) => {
    const entry = ok(await dispatcher.decompile(await fixture(ctx, 'fixture.pyz')));
    expect(entry.handlerId).toBe('python-archive');
    expect(entry.record.primary).toBe('__main__.py');
    const main = await fs.readFile(path.join(entry.outputDir, '__main__.py'), 'utf8');
    const dis = path.join(entry.outputDir, '__main__.dis.txt');
    const both = main + ((await exists(dis)) ? await fs.readFile(dis, 'utf8') : '');
    for (const name of NAMES['main'] ?? []) expect(both, name).toContain(name);
    await expectNames(entry, 'zipapp', 'inventory/pricing');
    await writeReport();
  });
});

describe('Other packagers', () => {
  it('py2exe: the scripts and the library come back', async (ctx) => {
    const entry = ok(await dispatcher.decompile(await fixture(ctx, 'py2exe', 'main.exe')));
    expect(entry.handlerId).toBe('python-py2exe');
    expect(entry.record.primary).toBe('main.py');
    const summary = await fs.readFile(path.join(entry.outputDir, '_summary.md'), 'utf8');
    expect(summary).toContain(`py2exe program, Python ${pyVersion}`);
    await expectNames(entry, 'py2exe', 'main', 'main', quality() === 'good');
    await expectNames(entry, 'py2exe', 'inventory/__init__');
    await expectNames(entry, 'py2exe', 'inventory/pricing');
    await writeReport();
  });

  const expectNuitka = async (file: string, warning: RegExp): Promise<void> => {
    const report = await detectFile(file);
    logger.info(`${path.basename(file)}: ${report.matches.map((m) => `${m.id} ${m.confidence}`).join(', ')}`);
    expect(report.matches.map((m) => m.id)).toContain('nuitka');
    expect(report.warnings.join(' ')).toMatch(warning);
  };

  it('Nuitka one-file program: named, only native code comes back', async (ctx) => {
    await expectNuitka(await fixture(ctx, 'nuitka', 'onefile.bin'), /Compiled with Nuitka.*one-file launcher/);
  });

  it('Nuitka standalone program: named, only native code comes back', async (ctx) => {
    await expectNuitka(await fixture(ctx, 'nuitka', 'standalone.bin'), /Compiled with Nuitka/);
  });
  it('Cython extension module: named, only native code comes back', async (ctx) => {
    const dir = await fixture(ctx, 'cython');
    const file = (await fs.readdir(dir)).find((f) => /^pricing.*\.(so|pyd)$/.test(f));
    if (!file) throw new Error(`no Cython module in ${dir}`);
    const report = await detectFile(path.join(dir, file));
    logger.info(`${file}: ${report.matches.map((m) => `${m.id} ${m.confidence} ${JSON.stringify(m.details)}`).join(', ')}`);
    expect(report.matches.map((m) => m.id)).toContain('cython-module');
    expect(report.warnings.join(' ')).toMatch(/Compiled with Cython/);
  });
});