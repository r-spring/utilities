// Builds the JavaScript fixtures for test/integration/js.itest.ts. CI only (see
// .github/workflows/decompilator-js.yml): run `npm ci` in this folder first, then
//
//   node build.mjs [out dir]        (default: ./out)
//
// The same small program (src/) goes through webpack 5 (with and without source maps,
// with code splitting, with the eval devtools), esbuild (plain and minified), Rollup, and
// javascript-obfuscator.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import webpack from 'webpack';
import * as esbuild from 'esbuild';
import { rollup } from 'rollup';
import JavaScriptObfuscator from 'javascript-obfuscator';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, process.argv[2] ?? 'out');
const log = (line) => process.stdout.write(`${line}\n`);

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

function runWebpack(name, config) {
  return new Promise((resolve, reject) => {
    webpack(
      {
        context: here,
        entry: './src/main.js',
        target: 'web',
        output: { path: path.join(out, name), filename: 'main.js', chunkFilename: 'chunk-[name].js' },
        ...config,
      },
      (err, stats) => {
        if (err) return reject(err);
        if (stats.hasErrors()) return reject(new Error(stats.toString('errors-only')));
        log(`webpack ${name}: ${Object.keys(stats.compilation.assets).sort().join(', ')}`);
        resolve();
      },
    );
  });
}

// webpack 5: production without a map (numeric ids, a JSONP chunk for the dynamic import),
// with a map file, with an inline map, development (ids are paths), and the two eval devtools.
await runWebpack('webpack-prod', { mode: 'production', devtool: false });
await runWebpack('webpack-map', { mode: 'production', devtool: 'source-map' });
await runWebpack('webpack-inline', { mode: 'production', devtool: 'inline-source-map' });
await runWebpack('webpack-dev', { mode: 'development', devtool: false });
await runWebpack('webpack-eval', { mode: 'development', devtool: 'eval' });
await runWebpack('webpack-eval-map', { mode: 'development', devtool: 'eval-source-map' });

// esbuild: path comments without minification; minified (CommonJS wrappers only); minified with a map.
const esbuildCommon = { absWorkingDir: here, entryPoints: ['src/main.js'], bundle: true, format: 'iife', logLevel: 'warning' };
await esbuild.build({ ...esbuildCommon, outfile: path.join(out, 'esbuild', 'main.js') });
await esbuild.build({ ...esbuildCommon, outfile: path.join(out, 'esbuild-min', 'main.js'), minify: true });
await esbuild.build({ ...esbuildCommon, outfile: path.join(out, 'esbuild-min-map', 'main.js'), minify: true, sourcemap: true });
log('esbuild: esbuild, esbuild-min, esbuild-min-map');

// Rollup: one scope for every module; with and without a map.
const bundle = await rollup({ input: path.join(here, 'src', 'rollup-main.js') });
await bundle.write({ file: path.join(out, 'rollup', 'main.js'), format: 'iife', name: 'fixture', inlineDynamicImports: true });
await bundle.write({ file: path.join(out, 'rollup-map', 'main.js'), format: 'iife', name: 'fixture', inlineDynamicImports: true, sourcemap: true });
await bundle.close();
log('rollup: rollup, rollup-map');

// javascript-obfuscator: string array with each encoding webcrack decodes, rotated and
// shuffled, names in the _0x style. Control-flow flattening and dead code are left out,
// so the check is about strings and names.
const secret = await readFile(path.join(here, 'src', 'secret.js'), 'utf8');
for (const encoding of ['base64', 'rc4']) {
  const result = JavaScriptObfuscator.obfuscate(secret, {
    seed: 1,
    compact: true,
    target: 'browser',
    identifierNamesGenerator: 'hexadecimal',
    renameGlobals: false,
    stringArray: true,
    stringArrayThreshold: 1,
    stringArrayEncoding: [encoding],
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayIndexShift: true,
    stringArrayWrappersCount: 1,
    stringArrayWrappersType: 'variable',
    controlFlowFlattening: false,
    deadCodeInjection: false,
    selfDefending: false,
    debugProtection: false,
    splitStrings: false,
    unicodeEscapeSequence: false,
  });
  await mkdir(path.join(out, 'obfuscated'), { recursive: true });
  await writeFile(path.join(out, 'obfuscated', `secret-${encoding}.js`), result.getObfuscatedCode());
}
log('javascript-obfuscator: obfuscated/secret-base64.js, obfuscated/secret-rc4.js');
