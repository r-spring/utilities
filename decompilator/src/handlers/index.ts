import type { HandlerRegistry } from '../dispatcher/registry.js';
import { CrxExtractHandler } from './crx-extract.js';
import { ZipBasedHandler } from './zip-based.js';
import { ElectronAsarHandler } from './electron-asar.js';
import { JsWebcrackHandler } from './js-webcrack.js';
import { JavaVineflowerHandler } from './java-vineflower.js';
import { JavaCfrHandler } from './java-cfr.js';
import { AndroidJadxHandler } from './android-jadx.js';
import { NativeGhidraHandler } from './native-ghidra.js';

/**
 * Single source of truth for the handler set.
 *
 * Each handler's `available()` decides whether it's a live candidate for a given
 * format. The dispatcher picks the highest-priority handler whose `available()`
 * is true. Adding a new tool is one file + one `registry.register(...)` line.
 */
export async function registerAllHandlers(registry: HandlerRegistry): Promise<void> {
  // Phase A — in-process, no external binaries
  registry.register(new CrxExtractHandler());
  registry.register(new ZipBasedHandler());
  registry.register(new ElectronAsarHandler());
  registry.register(new JsWebcrackHandler());

  // Phase C — Tier-1 dispatchers (JAR / external binary; need user-installed runtime)
  registry.register(new JavaVineflowerHandler());
  registry.register(new JavaCfrHandler());
  registry.register(new AndroidJadxHandler());
  registry.register(new NativeGhidraHandler());
}
