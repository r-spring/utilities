import { nestedCode, type PyCode, type PyObject } from './marshal.js';

/**
 * An outline of a code object, written as a Python stub: every class and function
 * with its parameters and first line, then the names and strings the code uses.
 * Used when pycdc cannot read the bytecode (an unsupported version, or no pycdc):
 * it is not the source, and its header says so.
 */

const CO_OPTIMIZED = 0x1;
const CO_VARARGS = 0x4;
const CO_VARKEYWORDS = 0x8;
const CO_COROUTINE = 0x80;
const CO_ASYNC_GENERATOR = 0x200;

function isClassBody(c: PyCode): boolean {
  // Functions have fast locals (CO_OPTIMIZED); class bodies never do. Python 2 class bodies set CO_NEWLOCALS.
  return (c.flags & CO_OPTIMIZED) === 0 && !c.name.startsWith('<');
}

function isHidden(c: PyCode): boolean {
  // Comprehensions, generator expressions, lambdas, annotation scopes.
  return c.name.startsWith('<') || c.name.startsWith('__annotate');
}

export function signature(c: PyCode): string {
  const positional = c.argcount;
  const names = c.varnames;
  const parts: string[] = [];
  for (let i = 0; i < positional; i++) {
    parts.push(names[i] ?? `arg${i}`);
    if (c.posonlyargcount > 0 && i === c.posonlyargcount - 1) parts.push('/');
  }
  let next = positional;
  const varargs = (c.flags & CO_VARARGS) !== 0;
  const kwOnly = names.slice(positional, positional + c.kwonlyargcount);
  next += c.kwonlyargcount;
  if (varargs) {
    // *args comes after the keyword-only names in co_varnames.
    parts.push(`*${names[next] ?? 'args'}`);
    next++;
  } else if (kwOnly.length > 0) {
    parts.push('*');
  }
  parts.push(...kwOnly);
  if ((c.flags & CO_VARKEYWORDS) !== 0) parts.push(`**${names[next] ?? 'kwargs'}`);
  return parts.join(', ');
}

function strings(consts: readonly PyObject[], out: Set<string>): void {
  for (const k of consts) {
    if (out.size >= 200) return;
    if (k.t === 'str' && k.v.length > 0 && k.v.length <= 200) out.add(k.v);
    else if (k.t === 'tuple' || k.t === 'frozenset') strings(k.items, out);
  }
}

/** The classes and functions a module defines, as stub lines ("class A:  # line 3"). */
export function outlineDefs(module: PyCode): string[] {
  const lines: string[] = [];
  const walk = (c: PyCode, indent: string): void => {
    let wrote = false;
    for (const k of c.consts) {
      if (k.t !== 'code' || isHidden(k.code)) continue;
      const child = k.code;
      if (isClassBody(child)) {
        lines.push(`${indent}class ${child.name}:  # line ${child.firstlineno}`);
        const before = lines.length;
        walk(child, `${indent}    `);
        if (lines.length === before) lines.push(`${indent}    ...`);
      } else {
        const asyncKw = (child.flags & (CO_COROUTINE | CO_ASYNC_GENERATOR)) !== 0 ? 'async ' : '';
        lines.push(`${indent}${asyncKw}def ${child.name}(${signature(child)}):  # line ${child.firstlineno}`);
        const before = lines.length;
        walk(child, `${indent}    `);
        if (lines.length === before) lines.push(`${indent}    ...`);
      }
      wrote = true;
    }
    if (!wrote && indent === '') lines.push('# (no functions or classes)');
  };
  walk(module, '');
  return lines;
}

/** Top-level class and function names a module defines. */
export function topLevelDefs(module: PyCode): string[] {
  return module.consts.flatMap((k) => (k.t === 'code' && !isHidden(k.code) ? [k.code.name] : []));
}

/** A stub of the code object's classes and functions, then what the code refers to. */
export function outline(module: PyCode, title: string, why: string): string {
  const lines: string[] = [`# Outline of ${title} (not the source)`, ...why.split('\n').map((l) => `# ${l}`), '', ...outlineDefs(module)];

  const names = new Set<string>(module.names);
  const texts = new Set<string>();
  strings(module.consts, texts);
  for (const { code } of nestedCode(module)) {
    for (const n of code.names) names.add(n);
    strings(code.consts, texts);
  }
  if (names.size > 0) {
    lines.push('', '# Names the code refers to (globals, attributes, imports):');
    const sorted = [...names].sort();
    for (let i = 0; i < sorted.length; i += 8) lines.push(`#   ${sorted.slice(i, i + 8).join(', ')}`);
  }
  if (texts.size > 0) {
    lines.push('', '# Text constants:');
    // JSON quoting keeps every constant on one comment line.
    for (const s of texts) lines.push(`#   ${JSON.stringify(s)}`);
  }
  return `${lines.join('\n')}\n`;
}
