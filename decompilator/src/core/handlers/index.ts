import type { Handler } from '../types.js';
import { CrxExtractHandler } from './crx.js';
import { ZipExtractHandler } from './zip.js';
import { AsarExtractHandler } from './asar.js';
import { JavaScriptFormatHandler, JavaScriptHandler } from './javascript.js';
import { CfrHandler, JadxHandler, VineflowerHandler } from './java.js';
import { GhidraHandler } from './ghidra.js';
import { DotnetIlspyHandler } from './dotnet.js';
import { WasmWabtHandler } from './wasm.js';
import { LuaListingHandler, LuaUnluacHandler, LuajitDecompilerHandler } from './lua.js';
import { EvmHeimdallHandler, EvmListingHandler } from './evm.js';
import { SwfFfdecHandler, SwfListingHandler } from './swf.js';
import { AutoitHandler } from './autoit.js';
import { MobileAppHandler } from './mobileApp.js';
import { BinaryPlistHandler, XamarinAssemblyHandler } from './mobileFiles.js';
import { HermesHandler } from './hermes.js';
import { DotnetDe4dotHandler } from './de4dot.js';
import { JadxDeobfHandler } from './jadxDeobf.js';
import { Il2CppHandler } from './il2cpp.js';
import { FlutterHandler } from './flutter.js';
import { UnityBundleHandler } from './unityBundle.js';
import { SevenZipHandler } from './sevenzip.js';
import { InnoextractHandler, InnounpHandler, LessmsiHandler } from './installers.js';
import { UpxHandler } from './upx.js';
import { ElectronAppHandler } from './electron.js';
import { Py2exeHandler, PyInstallerHandler, PycHandler, PythonArchiveHandler } from './python.js';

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
    new FlutterHandler(),
    new UnityBundleHandler(),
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
    new Il2CppHandler(),
    new LuaUnluacHandler(),
    new LuajitDecompilerHandler(),
    new LuaListingHandler(),
    new EvmHeimdallHandler(),
    new EvmListingHandler(),
    new SwfFfdecHandler(),
    new SwfListingHandler(),
    new AutoitHandler(),
    new DotnetDe4dotHandler(),
    new JadxDeobfHandler(),
    new PyInstallerHandler(),
    new Py2exeHandler(),
    new PycHandler(),
    new PythonArchiveHandler(),
    // Python, built in: unpacks and outlines when pycdc is declined or missing.
    new PyInstallerHandler(false),
    new Py2exeHandler(false),
    new PycHandler(false),
    new PythonArchiveHandler(false),
    // Archives, installers and packers: external programs, pinned downloads.
    new SevenZipHandler(),
    new InnounpHandler(),
    new InnoextractHandler(),
    new LessmsiHandler(),
    new UpxHandler(),
    // Ghidra: the user's installation, else a pinned download (always asked about: it is large).
    new GhidraHandler(),
  ];
}
