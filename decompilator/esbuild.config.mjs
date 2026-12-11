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
  minify: production,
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

// The MCP server (src/mcp): `node dist/mcp.js --allow <folder>`. Same core, no VS Code;
// it bundles the MCP SDK, which the extension itself never loads. The metafile lists
// the bundled packages for the licence check in .github/workflows/ai.yml.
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