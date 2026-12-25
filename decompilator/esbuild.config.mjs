import { build, context } from 'esbuild';
import { argv } from 'node:process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const watch = argv.includes('--watch');
const production = argv.includes('--production');

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  // webcrack is optional and loaded at run time only if it is installed next to the extension.
  external: ['vscode', 'webcrack'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: !production,
  // Not minified, even for release: code that reads as written is less likely to be taken
  // for obfuscated code by the stores' malware scans.
  minify: false,
  treeShaking: true,
  logLevel: 'info'
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log('[esbuild] watching…');
} else {
  await build(options);
}

// The JavaScript worker (dist/jsworker.js), a second, self-contained file: webcrack,
// Babel, QuickJS (WebAssembly, inlined) and js-beautify, run in their own process by
// the JavaScript handler. isolated-vm, webcrack's native sandbox, is never loaded
// (the worker gives webcrack a QuickJS sandbox instead), so it stays out of the bundle.
/** @type {import('esbuild').BuildOptions} */
const workerOptions = {
  ...options,
  entryPoints: ['src/jsworker/main.ts'],
  outfile: 'dist/jsworker.js',
  external: ['isolated-vm', 'supports-color'],
  // @codemod/utils re-exports Babel's compiler, which nothing here uses; see the stub.
  alias: { '@babel/core': './src/jsworker/stubs/babel-core.ts' },
  metafile: true,
};

if (watch) {
  const workerCtx = await context(workerOptions);
  await workerCtx.watch();
} else {
  const { metafile } = await build(workerOptions);
  await writeNotices(metafile, 'dist/jsworker.LICENSES.txt');
}

/** The licence of every package bundled into the worker, shipped next to it. */
async function writeNotices(metafile, target) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const dirs = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const p = input.replace(/\\/g, '/');
    const at = p.lastIndexOf('node_modules/');
    if (at < 0) continue;
    const rest = p.slice(at + 'node_modules/'.length).split('/');
    const name = rest[0]?.startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    dirs.add(`${p.slice(0, at)}node_modules/${name}`);
  }
  const sections = [];
  for (const dir of [...dirs].sort()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const file = fs.readdirSync(dir).find((n) => /^(licen[cs]e|copying)(\.|-|$)/i.test(n));
    const text = file ? fs.readFileSync(path.join(dir, file), 'utf8').trim() : `License: ${pkg.license ?? 'see the package'}`;
    sections.push(`${pkg.name} ${pkg.version} (${pkg.license ?? 'unknown'})\n${'-'.repeat(60)}\n${text}\n`);
  }
  const head = 'Third-party code bundled into dist/jsworker.js, with each package\'s licence.\n\n';
  fs.writeFileSync(target, head + sections.join('\n'), 'utf8');
}

// The MCP server (src/mcp): `node dist/mcp.js --allow <folder>`. Same core, no VS Code;
// it bundles the MCP SDK, which the extension itself never loads. The metafile lists
// the bundled packages for the licence check in .github/workflows/decompilator-ai.yml.
const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
/** @type {import('esbuild').BuildOptions} */
const mcpOptions = {
  ...options,
  entryPoints: ['src/mcp/main.ts'],
  outfile: 'dist/mcp.js',
  external: ['webcrack'],
  banner: { js: '#!/usr/bin/env node' },
  define: { __DECOMPILATOR_VERSION__: JSON.stringify(pkg.version) },
  metafile: true,
};

if (watch) {
  const mcpContext = await context(mcpOptions);
  await mcpContext.watch();
} else {
  const result = await build(mcpOptions);
  await mkdir('build', { recursive: true });
  await writeFile('build/mcp-meta.json', JSON.stringify(result.metafile));
}