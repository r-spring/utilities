#!/usr/bin/env node
// Builds src/core/mobile/hermes/opcodes.ts from Hermes' own instruction list
// (include/hermes/BCGen/HBC/BytecodeList.def, MIT licence, Copyright (c) Meta Platforms,
// Inc. and affiliates), one table per bytecode version, read at pinned commits.
//
//   node .github/scripts/hermes-opcodes.mjs           write the file
//   node .github/scripts/hermes-opcodes.mjs --check   fail when the file differs from upstream (CI)

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** Bytecode version -> the Hermes commit whose BytecodeList.def defines it. */
const SOURCES = [
  { version: 59, ref: 'v0.1.0', commit: 'f22a18f67da3f03db59c1ec715d6ec3776b03fbf' },
  { version: 60, ref: 'v0.1.1', commit: '40e9383bf4ca085442cb1edbe713f4e9fd893f6b' },
  { version: 62, ref: 'v0.2.1', commit: '5b6c59e7d8006bd14abe962e14717c31e723e4c4' },
  { version: 71, ref: 'v0.3.0', commit: 'aa46fee5cec632bdd34f90c36c1952286e1ec903' },
  { version: 74, ref: 'v0.4.0', commit: '3d6080301c693b226756120bca2aae99f163be80' },
  { version: 76, ref: 'v0.7.0', commit: '508f92cd1ea9d6e412a989a26de28d6de411227d' },
  { version: 83, ref: 'v0.8.0', commit: '86d1ee18781444ac5e5571cd43af9ae7b4a0eabb' },
  { version: 84, ref: 'v0.11.0', commit: '204045369cbbfac531867b780d72716422a2443d' },
  { version: 85, ref: 'rn/0.69-stable', commit: 'ee8941b8874132b8f83e4486b63ed5c19fc3f111' },
  { version: 89, ref: 'v0.12.0', commit: '7d3e091b59ff5e5a9e722718c01d81dab52d4300' },
  { version: 90, ref: 'rn/0.71-stable', commit: 'b34632e6c603fb375ac4c8f423b2ee9cc45bed97' },
  { version: 94, ref: 'rn/0.72-stable', commit: '80afaefd8fde1e57aeeeaf56302740039f59fc27' },
  { version: 96, ref: 'v0.13.0', commit: '4b3bf912cc0f705b51b71ce1a5b8bd79b93a451b' },
  { version: 98, ref: '250829098.0.0-stable', commit: 'fec0840ddc3c6a24f5dfafcf2e671d1b7cf8c28e' },
  { version: 99, ref: '260318099.0.0-stable', commit: '7c25ce75a14d9d25391a529e5880f8717088e985' },
];

const TYPE_CODES = { Reg8: 'r', Reg32: 'R', UInt8: 'b', UInt16: 'h', UInt32: 'w', Addr8: 'a', Addr32: 'A', Imm32: 'i', Double: 'd' };
const ANNOTATIONS = { OPERAND_STRING_ID: 's', OPERAND_FUNCTION_ID: 'f', OPERAND_BIGINT_ID: 'g' };

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const target = path.join(root, 'src', 'core', 'mobile', 'hermes', 'opcodes.ts');

async function fetchText(url) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.text();
    if (attempt >= 3) throw new Error(`${url}: HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

/** Strip comments, preprocessor lines (with continuations) and #ifdef HERMES_RUN_WASM blocks. */
function clean(def) {
  const text = def.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const out = [];
  let skipDepth = 0;
  let depth = 0;
  let continuing = false;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (continuing) {
      continuing = t.endsWith('\\');
      continue;
    }
    if (t.startsWith('#')) {
      continuing = t.endsWith('\\');
      if (/^#\s*if/.test(t)) {
        depth++;
        if (skipDepth === 0 && /^#\s*ifdef\s+HERMES_RUN_WASM\b/.test(t)) skipDepth = depth;
      } else if (/^#\s*endif/.test(t)) {
        if (skipDepth === depth) skipDepth = 0;
        depth--;
      }
      continue;
    }
    if (skipDepth === 0) out.push(line);
  }
  return out.join('\n');
}

function parse(def) {
  const ops = [];
  const byName = new Map();
  const add = (name, types) => {
    const op = { name, types: types.map((t) => {
      const c = TYPE_CODES[t];
      if (!c) throw new Error(`unknown operand type ${t} in ${name}`);
      return c;
    }), notes: [] };
    ops.push(op);
    byName.set(name, op);
  };
  const re = /\b(DEFINE_OPCODE_(\d)|DEFINE_JUMP_(\d)|OPERAND_STRING_ID|OPERAND_FUNCTION_ID|OPERAND_BIGINT_ID)\s*\(([^)]*)\)/g;
  for (const m of clean(def).matchAll(re)) {
    const args = m[4].split(',').map((s) => s.trim()).filter(Boolean);
    if (m[2] !== undefined) {
      const [name, ...types] = args;
      if (types.length !== Number(m[2])) throw new Error(`${name}: ${types.length} operands, expected ${m[2]}`);
      add(name, types);
    } else if (m[3] !== undefined) {
      const n = Number(m[3]);
      const extra = new Array(n - 1).fill('Reg8');
      add(args[0], ['Addr8', ...extra]);
      add(`${args[0]}Long`, ['Addr32', ...extra]);
    } else {
      const op = byName.get(args[0]);
      if (!op) throw new Error(`${m[1]} for unknown opcode ${args[0]}`);
      op.notes.push(`${ANNOTATIONS[m[1]]}${args[1]}`);
    }
  }
  if (ops.length < 100 || ops.length > 255) throw new Error(`${ops.length} opcodes: the definition file was not read correctly`);
  return ops.map((o) => `${o.name}:${o.types.join('')}${o.notes.length ? `:${o.notes.join(',')}` : ''}`).join(' ');
}

async function generate() {
  const tables = new Map();
  const versions = [];
  for (const s of SOURCES) {
    const base = `https://raw.githubusercontent.com/facebook/hermes/${s.commit}/include/hermes/BCGen/HBC`;
    const def = await fetchText(`${base}/BytecodeList.def`);
    const table = parse(def);
    let key = [...tables.entries()].find(([, t]) => t === table)?.[0];
    if (key === undefined) {
      key = `T${s.version}`;
      tables.set(key, table);
    }
    versions.push(`  ${s.version}: ${key}, // ${s.ref} (${s.commit.slice(0, 12)})`);
  }
  const lines = [
    '// Generated by .github/scripts/hermes-opcodes.mjs: do not edit. CI checks it against upstream.',
    '//',
    "// Opcode tables derived from Hermes' include/hermes/BCGen/HBC/BytecodeList.def,",
    '// Copyright (c) Meta Platforms, Inc. and affiliates, MIT licence (https://github.com/facebook/hermes).',
    '//',
    '// One table per bytecode version: opcodes in numbering order, "Name:operands[:notes]".',
    '// Operands: r Reg8, R Reg32, b UInt8, h UInt16, w UInt32, a Addr8, A Addr32, i Imm32, d Double.',
    '// Notes: sN operand N is a string id, fN a function id, gN a BigInt id (1-based).',
    '',
    ...[...tables.entries()].map(([k, t]) => `const ${k} = '${t}';`),
    '',
    '/** Bytecode version -> opcode table. */',
    'export const HERMES_OPCODE_TABLES: Readonly<Record<number, string>> = {',
    ...versions,
    '};',
    '',
  ];
  return lines.join('\n');
}

const text = await generate();
if (process.argv.includes('--check')) {
  const current = await readFile(target, 'utf8').catch(() => '');
  if (current.replace(/\r\n/g, '\n') !== text) {
    console.error(`${path.relative(root, target)} differs from the tables generated from upstream Hermes. Run: node .github/scripts/hermes-opcodes.mjs`);
    process.exit(1);
  }
  console.log(`${path.relative(root, target)} matches upstream Hermes for ${SOURCES.length} bytecode versions.`);
} else {
  await writeFile(target, text, 'utf8');
  console.log(`wrote ${path.relative(root, target)}`);
}
