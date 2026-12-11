// The npm packages bundled into dist/mcp.js, read from esbuild's metafile
// (build/mcp-meta.json, written by esbuild.config.mjs), with their licences.
// Fails on a licence outside the allowlist, or on a package that
// docs/THIRD_PARTY_LICENSES.md does not name. Run from the repository after a build:
//   node test/ai/bundled-licences.mjs
/* global process, console */
import { readFile } from 'node:fs/promises';

const ALLOWED = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD']);

const meta = JSON.parse(await readFile('build/mcp-meta.json', 'utf8'));
const doc = await readFile('docs/THIRD_PARTY_LICENSES.md', 'utf8');

/** "node_modules/a/node_modules/@s/b/x.js" -> "node_modules/a/node_modules/@s/b" */
function packageDir(input) {
  const parts = input.split('/');
  let at = -1;
  for (let i = 0; i < parts.length; i++) if (parts[i] === 'node_modules') at = i;
  if (at < 0) return undefined;
  const name = parts[at + 1]?.startsWith('@') ? parts.slice(at + 1, at + 3) : parts.slice(at + 1, at + 2);
  return [...parts.slice(0, at + 1), ...name].join('/');
}

const dirs = new Map();
for (const [input, info] of Object.entries(meta.inputs)) {
  const dir = packageDir(input);
  if (dir) dirs.set(dir, (dirs.get(dir) ?? 0) + info.bytes);
}

const problems = [];
const rows = [];
for (const [dir, bytes] of [...dirs].sort()) {
  const pkg = JSON.parse(await readFile(`${dir}/package.json`, 'utf8'));
  const licence = typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license ?? pkg.licenses ?? 'none');
  const ok = licence
    .replace(/[()]/g, '')
    .split(/\s+OR\s+/)
    .some((l) => ALLOWED.has(l.trim()));
  rows.push(`${pkg.name}@${pkg.version}  ${licence}  ${Math.round(bytes / 1024)} KB in`);
  if (!ok) problems.push(`${pkg.name}@${pkg.version}: licence ${licence} is not on the allowlist`);
  if (!doc.includes(`| ${pkg.name} |`)) problems.push(`${pkg.name}: missing from docs/THIRD_PARTY_LICENSES.md`);
}

console.log(`Bundled into dist/mcp.js (${dirs.size} packages):`);
for (const r of rows) console.log(`  ${r}`);
const out = meta.outputs['dist/mcp.js'];
if (out) console.log(`dist/mcp.js: ${Math.round(out.bytes / 1024)} KB`);
if (problems.length > 0) {
  for (const p of problems) console.error(`::error::${p}`);
  process.exit(1);
}
