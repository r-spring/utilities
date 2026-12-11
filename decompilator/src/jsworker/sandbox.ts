import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline, type QuickJSSyncVariant, type QuickJSWASMModule } from 'quickjs-emscripten-core';
import * as releaseSync from '@jitl/quickjs-singlefile-cjs-release-sync';

/**
 * The sandbox webcrack uses to run an obfuscator's string decoder.
 *
 * webcrack's own Node sandbox needs the native `isolated-vm` module. This one runs the
 * code in QuickJS compiled to WebAssembly (quickjs-emscripten, MIT): a separate
 * JavaScript engine with its own heap, no `require`, no `process`, no file system and
 * no network, because nothing from the host is put into it. Each call gets a fresh
 * runtime with a memory limit and a deadline, and only a JSON string comes back out.
 */

export interface SandboxLimits {
  timeoutMs: number;
  memoryBytes: number;
}

export interface SandboxStats {
  calls: number;
  failures: number;
}

/** Same signature as webcrack's `Sandbox`. */
export type Sandbox = (code: string) => Promise<unknown>;

let engine: Promise<QuickJSWASMModule> | undefined;

function variant(): QuickJSSyncVariant {
  // A CommonJS module seen through ESM interop may wrap its default export once more.
  let v: unknown = releaseSync;
  for (let i = 0; i < 3 && v && typeof v === 'object' && !('importFFI' in v) && 'default' in v; i++) v = (v as { default: unknown }).default;
  return v as QuickJSSyncVariant;
}

function quickjs(): Promise<QuickJSWASMModule> {
  engine ??= newQuickJSWASMModuleFromVariant(variant());
  return engine;
}

/** atob and btoa, which some decoders call; QuickJS, like a bare V8 isolate, has neither. */
const POLYFILLS = `
(function () {
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  globalThis.atob = function (input) {
    var str = String(input).replace(/[=\\s]+$/, ''), out = '', bc = 0, bs = 0, buffer, idx = 0;
    while ((buffer = str.charAt(idx++))) {
      buffer = chars.indexOf(buffer);
      if (buffer < 0) continue;
      bs = bc % 4 ? bs * 64 + buffer : buffer;
      if (bc++ % 4) out += String.fromCharCode(255 & (bs >> ((-2 * bc) & 6)));
    }
    return out;
  };
  globalThis.btoa = function (input) {
    var str = String(input), out = '';
    for (var block = 0, charCode, idx = 0, map = chars; str.charAt(idx | 0) || ((map = '='), idx % 1); out += map.charAt(63 & (block >> (8 - (idx % 1) * 8)))) {
      charCode = str.charCodeAt((idx += 3 / 4));
      block = (block << 8) | charCode;
    }
    return out;
  };
})();
`;

const UNDEFINED_MARK = '\u0000decompilator:undefined';

/**
 * Wraps the decoder expression so that the sandbox returns a JSON string, with
 * `undefined` array items marked (JSON would turn them into null). JSON.stringify and
 * Array.isArray are captured before the obfuscated code runs, so it cannot replace them.
 */
function wrap(code: string): string {
  return `(function (stringify, isArray, mark) {
  var result = (${code}
);
  if (isArray(result)) {
    var copy = [];
    for (var i = 0; i < result.length; i++) copy[i] = result[i] === undefined ? mark : result[i];
    result = copy;
  } else if (result === undefined) {
    result = mark;
  }
  return stringify(result);
})(JSON.stringify, Array.isArray, ${JSON.stringify(UNDEFINED_MARK)})`;
}

function describe(dumped: unknown): string {
  if (dumped && typeof dumped === 'object') {
    const e = dumped as { name?: unknown; message?: unknown };
    if (typeof e.message === 'string') return `${typeof e.name === 'string' ? `${e.name}: ` : ''}${e.message}`;
  }
  return String(dumped);
}

export function createQuickJsSandbox(limits: SandboxLimits, stats: SandboxStats = { calls: 0, failures: 0 }): Sandbox {
  return async (code: string): Promise<unknown> => {
    stats.calls++;
    const QuickJS = await quickjs();
    const runtime = QuickJS.newRuntime();
    try {
      runtime.setMemoryLimit(limits.memoryBytes);
      runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + limits.timeoutMs));
      const vm = runtime.newContext();
      try {
        vm.unwrapResult(vm.evalCode(POLYFILLS, 'polyfills.js')).dispose();
        const handle = (() => {
          try {
            return vm.unwrapResult(vm.evalCode(wrap(code), 'obfuscated.js'));
          } catch (err) {
            stats.failures++;
            throw new Error(`the string decoder failed in the QuickJS sandbox: ${describe(err)}`);
          }
        })();
        const json = vm.typeof(handle) === 'string' ? vm.getString(handle) : undefined;
        handle.dispose();
        if (json === undefined) {
          stats.failures++;
          throw new Error('the string decoder returned a value that cannot be copied out of the sandbox');
        }
        return JSON.parse(json, (_key, value: unknown) => (value === UNDEFINED_MARK ? undefined : value));
      } finally {
        vm.dispose();
      }
    } finally {
      runtime.dispose();
    }
  };
}
