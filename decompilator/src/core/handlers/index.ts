import type { Handler } from '../types.js';
import { CrxExtractHandler } from './crx.js';
import { ZipExtractHandler } from './zip.js';
import { AsarExtractHandler } from './asar.js';
import { JavaScriptFormatHandler, JavaScriptHandler } from './javascript.js';
import { CfrHandler, JadxHandler, VineflowerHandler } from './java.js';
import { GhidraHandler } from './ghidra.js';
import { DotnetIlspyHandler } from './dotnet.js';
import { WasmWabtHandler } from './wasm.js';
import { MobileAppHandler } from './mobileApp.js';
import { BinaryPlistHandler, XamarinAssemblyHandler } from './mobileFiles.js';
import { HermesHandler } from './hermes.js';
import { SevenZipHandler } from './sevenzip.js';
import { InnoextractHandler, LessmsiHandler } from './installers.js';
import { UpxHandler } from './upx.js';
import { ElectronAppHandler } from './electron.js';

export interface DefaultHandlerOptions {
  /** The JavaScript worker script; tests point it at a fresh build. Default: dist/jsworker.js. */
  jsWorkerPath?: string | undefined;
}

/** The handler set. Adding a tool is one handler file and one line here. */
export function createDefaultHandlers(opts: DefaultHandlerOptions = {}): Handler[] {
  return [
    // In-process, no external programs.
    new CrxExtractHandler(),
    new ZipExtractHandler(),
    new AsarExtractHandler(),
    new MobileAppHandler(),
    new XamarinAssemblyHandler(),
    new BinaryPlistHandler(),
    new HermesHandler(),
    new ElectronAppHandler(),
    // JavaScript: source maps in process; unbundling and deobfuscation in the worker process.
    new JavaScriptHandler({ workerPath: opts.jsWorkerPath }),
    new JavaScriptFormatHandler({ workerPath: opts.jsWorkerPath }),
    // External tools: found on the machine or downloaded on first use (pinned and checked).
    new JadxHandler(),
    new VineflowerHandler(),
    new CfrHandler(),
    new DotnetIlspyHandler(),
    new WasmWabtHandler(),
    // Archives, installers and packers: external programs, pinned downloads.
    new SevenZipHandler(),
    new InnoextractHandler(),
    new LessmsiHandler(),
    new UpxHandler(),
    // Ghidra: the user's installation, else a pinned download (always asked about: it is large).
    new GhidraHandler(),
  ];
}
