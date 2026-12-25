import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import type { Availability, ChildHint, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { errorMessage, UserError } from '../types.js';
import { runProcess, describeRunFailure } from '../process/run.js';
import type { Lookup, Toolbox } from '../toolchain/toolbox.js';
import { openFileSource } from '../detect/source.js';
import { availabilityOf, exists, lineSplitter, toolInfo } from './common.js';
import { hint, ENCRYPTED_ADVICE } from './mobileApp.js';
import { findIl2CppGame, type Il2CppGame } from '../mobile/il2cpp.js';
import { il2cppMetadataEra, il2cppMetadataInfo } from '../mobile/unity.js';
import { rankAssemblies } from '../mobile/frameworks.js';
import { machoEncryption } from '../mobile/fairplay.js';
import { readMethodAddresses } from '../mobile/cliMetadata.js';
import { formatBytes } from '../util/bytes.js';

/**
 * Unity IL2CPP games with Cpp2IL. IL2CPP turns a game's C# into C++ and then into native
 * code; the names of every type, field and method stay in global-metadata.dat. Cpp2IL
 * reads the metadata with the native binary and rebuilds the game's assemblies: every
 * type, field and method signature, each method marked with its address in the binary
 * (`[Address(RVA = "0x…")]`), with empty bodies. ILSpy then shows them as C#.
 *
 * The method addresses also go into method-addresses.tsv, with a Ghidra script that names
 * the functions of the native binary from it.
 */

const GAME_ASSEMBLIES_MAIN = 3;
const GHIDRA_SCRIPT = 'ApplyIl2CppNames.java';

export async function lookupCpp2il(toolbox: Toolbox): Promise<Lookup> {
  const m = toolbox.manager;
  const installed = m ? await m.installed('cpp2il') : undefined;
  if (installed) {
    return { found: true, tool: { id: 'cpp2il', name: 'Cpp2IL', path: installed.entry, home: path.dirname(installed.entry), version: installed.version, source: 'downloaded', managed: true } };
  }
  const download = m?.downloadInfo('cpp2il');
  if (download) return { found: false, reason: 'Cpp2IL is not downloaded yet; Decompilator can download it.', download };
  return { found: false, reason: m ? `Cpp2IL publishes no build for ${toolbox.platform}.` : 'Cpp2IL is downloaded on first use, and downloading is not available here.' };
}

export class Il2CppHandler implements Handler {
  readonly id = 'mobile-il2cpp';
  readonly displayName = 'Cpp2IL (Unity IL2CPP games)';
  readonly formats = ['il2cpp-metadata'];
  readonly priority = 100;
  readonly externalTool = { id: 'cpp2il', name: 'Cpp2IL' };

  async available(env: HandlerEnvironment): Promise<Availability> {
    const l = await lookupCpp2il(env.toolbox);
    return availabilityOf([l], l.found ? toolInfo(l.tool, 'Cpp2IL') : { name: 'Cpp2IL', version: l.download?.version });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const head = Buffer.alloc(8);
    const fh = await fs.open(ctx.input.path, 'r');
    try {
      await fh.read(head, 0, 8, 0);
    } finally {
      await fh.close();
    }
    const meta = il2cppMetadataInfo(new Uint8Array(head));
    if (!meta?.plain) {
      return {
        ok: false,
        message:
          'This global-metadata.dat is encrypted or obfuscated (its magic number is missing). The game decrypts it in memory at start-up; Cpp2IL cannot read it as it is, so the C# names cannot be recovered from this file.',
      };
    }
    const game = await findIl2CppGame(ctx.input.path);
    if (!game.binary) {
      return {
        ok: false,
        message:
          'Cpp2IL needs the game\'s native code next to the metadata, and it was not found in the folders above it: lib/<abi>/libil2cpp.so (Android), GameAssembly.dll (Windows), GameAssembly.so (Linux), Frameworks/GameAssembly.dylib (macOS) or Frameworks/UnityFramework.framework/UnityFramework (iOS). Decompile the APK, IPA or game folder\'s metadata from where the game keeps it.',
      };
    }
    if (!game.unityVersion) {
      return {
        ok: false,
        message:
          'Cpp2IL needs the Unity version the game was built with, and it was not found: no unity-version.txt next to the metadata, no globalgamemanagers or data.unity3d in the data folder, and no version string in the engine binary.',
      };
    }
    const binary = game.binary;
    if (binary.platform === 'ios' || binary.platform === 'macos') {
      const src = await openFileSource(binary.path);
      try {
        const slices = await machoEncryption(src);
        if (slices?.some((s) => s.encrypted)) {
          return { ok: false, message: `${path.basename(binary.path)} is encrypted with App Store FairPlay, so Cpp2IL cannot read the game's code. ${ENCRYPTED_ADVICE}` };
        }
      } finally {
        await src.close();
      }
    }

    const [cpp2il] = await ctx.env.toolbox.ensure([await lookupCpp2il(ctx.env.toolbox)], {
      signal: ctx.signal,
      progress: ctx.progress,
      purpose: `read the Unity game "${ctx.input.name}" with Cpp2IL`,
    });
    if (!cpp2il) return { ok: false, message: 'Cpp2IL could not be set up.' };
    const tool: ToolInfo = toolInfo(cpp2il, 'Cpp2IL');

    // Plain ASCII names in the temp folder, so no file name reaches the command line.
    const inDir = path.join(ctx.tempDir, 'in');
    await fs.mkdir(inDir, { recursive: true });
    const stagedMeta = path.join(inDir, 'global-metadata.dat');
    const stagedBin = path.join(inDir, binary.platform === 'windows' ? 'GameAssembly.dll' : binary.platform === 'android' || binary.platform === 'linux' ? 'libil2cpp.so' : 'GameAssembly');
    await fs.copyFile(ctx.input.path, stagedMeta, fsConstants.COPYFILE_FICLONE);
    await fs.copyFile(binary.path, stagedBin, fsConstants.COPYFILE_FICLONE);
    const asmDir = path.join(ctx.outDir, 'assemblies');

    const tail: string[] = [];
    const onLine = lineSplitter((raw) => {
      // eslint-disable-next-line no-control-regex
      const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim();
      if (!line) return;
      tail.push(line);
      if (tail.length > 40) tail.shift();
      ctx.env.logger.trace(`cpp2il: ${line}`);
      const step = /\[(Info|Warn)\]\s*(?:\[[^\]]*\]\s*)?(.*)$/.exec(line);
      if (step?.[2] && step[2].length < 160) ctx.progress.report({ message: `Cpp2IL: ${step[2]}` });
    });
    ctx.progress.report({ message: 'Cpp2IL: reading the game (this can take minutes)…' });
    const r = await runProcess(cpp2il.path, {
      args: [
        '--force-binary-path',
        stagedBin,
        '--force-metadata-path',
        stagedMeta,
        '--force-unity-version',
        game.unityVersion,
        '--output-as',
        'dll_default',
        '--use-processor',
        'attributeinjector',
        '--output-to',
        asmDir,
      ],
      cwd: ctx.tempDir,
      env: {
        ...process.env,
        // A single-file .NET program unpacks its native parts here; no culture data is needed.
        DOTNET_BUNDLE_EXTRACT_BASE_DIR: path.join(ctx.tempDir, 'dotnet'),
        DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1',
        DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      },
      timeoutMs: ctx.env.processTimeoutMs,
      signal: ctx.signal,
      onStdout: onLine,
      onStderr: onLine,
      logger: ctx.env.logger,
    });
    if (r.cancelled) return { ok: false, message: 'Cancelled.', tool };
    const dlls = (await fs.readdir(asmDir).catch(() => [] as string[])).filter((n) => n.toLowerCase().endsWith('.dll')).sort();
    if (!r.ok || dlls.length === 0) {
      const said = tail.filter((l) => /fail|error|exception/i.test(l)).slice(-3).join(' | ');
      const obfuscated = /metadata|header|magic|unsupported/i.test(said) ? ' The metadata or the binary may be protected against these tools.' : '';
      return { ok: false, message: `${describeRunFailure(r, 'Cpp2IL', ctx.env.processTimeoutMs)}${said ? ` Cpp2IL said: ${said}` : ''}${obfuscated}`, tool };
    }

    ctx.progress.report({ message: 'reading the method addresses…' });
    const warnings: string[] = [];
    const rows: string[] = ['rva\toffset\tlength\tassembly\tname'];
    const perAssembly = new Map<string, number>();
    for (const dll of dlls) {
      try {
        const addresses = readMethodAddresses(await fs.readFile(path.join(asmDir, dll)));
        perAssembly.set(dll, addresses.length);
        for (const a of addresses) rows.push([a.rva, a.offset, a.length, dll.replace(/\.dll$/i, ''), `${a.namespace ? `${a.namespace}.` : ''}${a.type}$$${a.method}`].join('\t'));
      } catch (err) {
        warnings.push(`${dll}: the method addresses could not be read (${errorMessage(err)}).`);
      }
    }
    const methods = rows.length - 1;
    if (methods > 0) await fs.writeFile(path.join(ctx.outDir, 'method-addresses.tsv'), `${rows.join('\n')}\n`, 'utf8');
    else warnings.push('Cpp2IL wrote no method addresses, so the native functions cannot be named.');
    const script = path.join(ctx.env.resourcesDir, 'scripts', 'ghidra', GHIDRA_SCRIPT);
    const haveScript = methods > 0 && (await exists(script));
    if (haveScript) {
      await fs.mkdir(path.join(ctx.outDir, 'ghidra'), { recursive: true });
      await fs.copyFile(script, path.join(ctx.outDir, 'ghidra', GHIDRA_SCRIPT));
    }

    const own = rankAssemblies(dlls, true);
    const children: ChildHint[] = [
      ...own.map((d, i) => hint(`assemblies/${d}`, i < GAME_ASSEMBLIES_MAIN, i === 0 ? 'the game\'s own C# (types, signatures, addresses)' : 'game code')),
    ];
    const binSize = (await fs.stat(binary.path)).size;
    await fs.writeFile(
      path.join(ctx.outDir, 'index.md'),
      report({ name: ctx.input.name, game, metadataVersion: meta.version, binSize, dlls, own, perAssembly, methods, haveScript, tool, warnings }),
      'utf8',
    );
    return { ok: true, primary: 'index.md', language: 'markdown', warnings, tool, children: children.length > 0 ? { files: children } : undefined };
  }
}

const PLATFORM_NAMES: Record<string, string> = { android: 'Android', windows: 'Windows', linux: 'Linux', macos: 'macOS', ios: 'iOS' };

function report(r: {
  name: string;
  game: Il2CppGame;
  metadataVersion: number;
  binSize: number;
  dlls: string[];
  own: string[];
  perAssembly: Map<string, number>;
  methods: number;
  haveScript: boolean;
  tool: ToolInfo;
  warnings: string[];
}): string {
  const bin = r.game.binary;
  if (!bin) throw new UserError('No binary.');
  const binName = bin.abi ? `lib/${bin.abi}/libil2cpp.so` : path.basename(bin.path);
  const md = [
    `# ${r.name}`,
    '',
    `Unity IL2CPP game (${PLATFORM_NAMES[bin.platform] ?? bin.platform}${bin.abi ? `, ${bin.abi}` : ''}), read with ${r.tool.name} ${r.tool.version ?? ''}.`.replace(' .', '.'),
    '',
    `- Unity version: ${r.game.unityVersion ?? '?'} (from ${r.game.versionSource ?? '?'})`,
    `- Metadata version: ${r.metadataVersion} (${il2cppMetadataEra(r.metadataVersion)})`,
    `- Native code: ${binName} (${formatBytes(r.binSize)})`,
    `- Assemblies rebuilt: ${r.dlls.length}; the game's own: ${r.own.length > 0 ? r.own.join(', ') : 'none apart from Unity and .NET'}`,
    `- Methods with an address: ${r.methods.toLocaleString('en-US')}`,
    '',
    '## What this is',
    '',
    'IL2CPP compiles a game\'s C# to native code, so the method bodies exist only as machine code. The metadata keeps every type, field, property and method signature, and Cpp2IL rebuilds the assemblies from it: ILSpy shows them as C# with empty bodies, each method marked `[Address(RVA = "0x…", Offset = "0x…")]` with where its code is in the native binary.',
    '',
    'To read a method\'s code, open the native binary in Ghidra and go to that address.',
    '',
  ];
  if (r.methods > 0) {
    md.push('## Naming the native functions in Ghidra', '');
    md.push('- method-addresses.tsv lists every method: its address (RVA, relative to the image base), file offset, size and `Namespace.Type$$Method` name.');
    if (r.haveScript) {
      md.push(
        `- ghidra/${GHIDRA_SCRIPT} names the functions from it. In Ghidra, import and analyse ${binName}, add the ghidra folder in the Script Manager, run ${GHIDRA_SCRIPT} and pick method-addresses.tsv. Headless: \`analyzeHeadless <project> <name> -process ${path.basename(bin.path)} -scriptPath ghidra -postScript ${GHIDRA_SCRIPT} method-addresses.tsv\`.`,
      );
    }
    md.push('- Decompilator does not run Ghidra on the game by itself: an IL2CPP binary holds tens of thousands of functions, and decompiling all of them takes hours.', '');
  }
  md.push('## Assemblies', '', '| Assembly | Methods with an address |', '|---|---|');
  const order = [...r.own, ...r.dlls.filter((d) => !r.own.includes(d))];
  for (const d of order) md.push(`| [${d}](assemblies/${d}) | ${r.perAssembly.get(d)?.toLocaleString('en-US') ?? 'could not be read'} |`);
  md.push('');
  if (r.warnings.length > 0) md.push('## Problems', '', ...r.warnings.map((w) => `- ${w}`), '');
  return md.join('\n');
}
