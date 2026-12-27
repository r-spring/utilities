import { errorMessage } from '../types.js';
import type { InstallOptions, ToolchainManager } from './manager.js';
import type { ToolRow } from './status.js';

/**
 * Choosing and installing tools, without VS Code: the tools grouped by what people want
 * to open and described in plain words, what has to come along for each of them, and
 * installing several at once. The "Decompilator Tools" page shows it (see setupView.ts).
 *
 * Versions, sizes, licences, addresses and checksums are never written here: they come
 * from the manifest, so what the page says is what is downloaded.
 */

export interface ToolFacts {
  name: string;
  /** What it does, for someone who has never heard of it. */
  does: string;
  madeBy: string;
  /** Rows that must be there for it to run. */
  needs?: readonly string[] | undefined;
  /** The setting that points at a copy the user installed. */
  setting?: string | undefined;
}

/** By row key (status.ts). */
export const FACTS: Readonly<Record<string, ToolFacts>> = {
  'decompilator-rs': {
    name: 'Decompilator-RS (Verified Rust engine)',
    does: 'Formally verified Rust static analyzer for binary hardening, safe AI model scanning, Electron fuses, Godot PCK, SQLite, JS/Electron graphs and binary diffing.',
    madeBy: 'Robert Spring (r-spring/utilities)',
    setting: 'decompilator.rustEngine.path',
  },
  jadx: {
    name: 'JADX',
    does: 'Turns Android apps back into Java source, with their resources and manifest.',
    madeBy: 'skylot and contributors',
    needs: ['java'],
    setting: 'decompilator.jadx.path',
  },
  vineflower: {
    name: 'Vineflower',
    does: 'Turns Java programs back into source. The first choice for JAR and class files.',
    madeBy: 'the Vineflower team',
    needs: ['java'],
    setting: 'decompilator.vineflower.path',
  },
  cfr: {
    name: 'CFR',
    does: 'A second Java decompiler, for the files Vineflower cannot read.',
    madeBy: 'Lee Benfield',
    needs: ['java'],
    setting: 'decompilator.cfr.path',
  },
  ilspycmd: {
    name: 'ILSpy',
    does: 'Turns .NET programs and libraries back into a C# project.',
    madeBy: 'the ILSpy team',
    needs: ['dotnet'],
    setting: 'decompilator.ilspycmd.path',
  },
  '7zip': {
    name: '7-Zip',
    does: 'Unpacks installers, disk images, RAR, 7z, CAB and other archives.',
    madeBy: 'Igor Pavlov',
    setting: 'decompilator.sevenZip.path',
  },
  innounp: {
    name: 'innounp',
    does: 'Unpacks installers made with Inno Setup, new ones too, and rebuilds their setup script.',
    madeBy: 'QuickeneR, Ariman and Jürgen Rathlev',
    setting: 'decompilator.innounp.path',
  },
  innoextract: {
    name: 'innoextract',
    does: 'Unpacks installers made with Inno Setup up to 6.1.',
    madeBy: 'Daniel Scharrer',
    setting: 'decompilator.innoextract.path',
  },
  lessmsi: {
    name: 'lessmsi',
    does: 'Unpacks Windows Installer packages (MSI) with their real file names.',
    madeBy: 'Scott Willeke',
    setting: 'decompilator.lessmsi.path',
  },
  upx: {
    name: 'UPX',
    does: 'Unpacks programs that were compressed with UPX, so the real program can be read.',
    madeBy: 'Markus Oberhumer, László Molnár and John Reiser',
    setting: 'decompilator.upx.path',
  },
  pycdc: {
    name: 'pycdc',
    does: 'Turns Python bytecode back into source, and lists its exact instructions.',
    madeBy: 'Michael Hansen',
    setting: 'decompilator.pycdc.path',
  },
  wabt: {
    name: 'WABT',
    does: 'Turns WebAssembly into readable pseudo-code and its exact text form.',
    madeBy: 'the WebAssembly project',
    setting: 'decompilator.wabt.path',
  },
  ghidra: {
    name: 'Ghidra',
    does: 'Turns Windows, Linux and macOS programs into C code, function by function.',
    madeBy: 'the US National Security Agency, as open source',
    needs: ['jdk'],
    setting: 'decompilator.ghidra.path',
  },
  de4dot: {
    name: 'de4dot',
    does: 'Cleans up .NET programs whose names were scrambled on purpose, before ILSpy reads them.',
    madeBy: '0xd4d, kept up to date by Andrii Kurdiumov',
    needs: ['ilspycmd'],
  },
  cpp2il: {
    name: 'Cpp2IL',
    does: 'Rebuilds the C# types and method signatures of a Unity game from its files.',
    madeBy: 'Sam Byass',
    needs: ['ilspycmd'],
  },
  unluac: {
    name: 'unluac',
    does: 'Turns Lua 5.0 to 5.4 bytecode back into Lua source.',
    madeBy: 'tehtmi',
    needs: ['java'],
  },
  'luajit-decompiler-v2': {
    name: 'LuaJIT Decompiler v2',
    does: 'Turns LuaJIT bytecode back into Lua source.',
    madeBy: 'marsinator358',
  },
  ffdec: {
    name: 'JPEXS Free Flash Decompiler',
    does: 'Reads the scripts in Flash movies.',
    madeBy: 'Jindra Petřík',
    needs: ['java'],
  },
  heimdall: {
    name: 'heimdall',
    does: 'Turns the bytecode of Ethereum smart contracts into Solidity-like source.',
    madeBy: 'Jonathan Becker',
  },
  java: {
    name: 'Java runtime',
    does: 'Runs the tools that are written in Java. Only Decompilator uses it: it does not become the Java of your computer.',
    madeBy: 'Eclipse Adoptium (Temurin)',
    setting: 'decompilator.java.path',
  },
  jdk: {
    name: 'Java development kit',
    does: 'Runs Ghidra, which compiles small scripts while it works and so needs the full kit.',
    madeBy: 'Eclipse Adoptium (Temurin)',
    setting: 'decompilator.java.path',
  },
  dotnet: {
    name: '.NET runtime',
    does: 'Runs ILSpy on this kind of computer. Only Decompilator uses it.',
    madeBy: 'Microsoft',
    setting: 'decompilator.dotnet.path',
  },
};

/** Rows that are never chosen: they come along when a chosen tool needs them and no copy was found. */
export const RUNTIMES: readonly string[] = ['java', 'jdk', 'dotnet'];

/** Something people want to open, and the tools for it. */
export interface Pack {
  id: string;
  title: string;
  files: string;
  gives: string;
  /** What still happens when its tools are not there. */
  without: string;
  /** Row keys; the ones a platform does not have are left out. */
  tools: readonly string[];
  recommended: boolean;
}

export const PACKS: readonly Pack[] = [
  {
    id: 'java',
    title: 'Android and Java apps',
    files: '.apk .aab .dex .jar .war .class',
    gives: 'Java source, the app’s resources and a readable manifest.',
    without: 'the archive is unpacked and an Android manifest is readable, but the code stays compiled.',
    tools: ['jadx', 'vineflower', 'cfr'],
    recommended: true,
  },
  {
    id: 'rust-engine',
    title: 'Verified Rust engine (Decompilator-RS)',
    files: 'PE/ELF/Mach-O, GGUF/safetensors/pickle, Electron fuses, Bun/Deno/Node SEA, Godot .pck, SQLite, JS graphs',
    gives: 'Formally verified static inspection, safe AI model scanning, Electron/JS architecture maps, deep unpacking and two-file diffing.',
    without: 'standard built-in and external handlers still work; Rust inspect, deep open and diff commands ask to download it.',
    tools: ['decompilator-rs'],
    recommended: true,
  },
  {
    id: 'dotnet',
    title: '.NET programs and libraries',
    files: '.dll .exe',
    gives: 'A C# project, opened at its Main method.',
    without: 'Decompilator says which .NET a file was made for, but shows no code.',
    tools: ['ilspycmd'],
    recommended: true,
  },
  {
    id: 'installers',
    title: 'Installers and archives',
    files: '.exe .msi .7z .rar .cab .iso .deb .rpm .tar.gz',
    gives: 'The files inside, ready to be opened in turn.',
    without: 'ZIP files and everything built on them still open; these do not.',
    tools: ['7zip', 'innounp', 'innoextract', 'lessmsi', 'upx'],
    recommended: true,
  },
  {
    id: 'python',
    title: 'Python programs',
    files: '.pyc, and .exe made with PyInstaller or py2exe',
    gives: 'Python source, with the exact instructions beside it.',
    without: 'the files inside still come out, with an outline of names instead of source.',
    tools: ['pycdc'],
    recommended: true,
  },
  {
    id: 'wasm',
    title: 'WebAssembly',
    files: '.wasm',
    gives: 'Readable pseudo-code and the exact text form.',
    without: 'WebAssembly files are recognised, but not opened.',
    tools: ['wabt'],
    recommended: true,
  },
  {
    id: 'native',
    title: 'Windows, Linux and macOS programs',
    files: '.exe .dll .so .dylib, and programs without an extension',
    gives: 'C code for each function, with strings, imports and who calls whom.',
    without: 'Decompilator names the compiler, packer and symbols, but shows no code.',
    tools: ['ghidra'],
    recommended: false,
  },
  {
    id: 'unity',
    title: 'Unity games',
    files: 'global-metadata.dat next to GameAssembly.dll or libil2cpp.so',
    gives: 'The game’s types and method signatures as C#.',
    without: 'the game is recognised, but not opened.',
    tools: ['cpp2il'],
    recommended: false,
  },
  {
    id: 'scrambled',
    title: 'Scrambled .NET programs',
    files: '.dll .exe with names made unreadable on purpose',
    gives: 'Usable placeholder names, and strings decoded where that is possible.',
    without: 'ILSpy shows the code with its scrambled names.',
    tools: ['de4dot'],
    recommended: false,
  },
  {
    id: 'lua',
    title: 'Lua scripts',
    files: '.luac, and LuaJIT bytecode',
    gives: 'Lua source.',
    without: 'a listing of every function’s instructions opens instead.',
    tools: ['unluac', 'luajit-decompiler-v2'],
    recommended: false,
  },
  {
    id: 'flash',
    title: 'Flash movies',
    files: '.swf',
    gives: 'The ActionScript source.',
    without: 'the images, sounds and a listing of the movie still come out.',
    tools: ['ffdec'],
    recommended: false,
  },
  {
    id: 'evm',
    title: 'Ethereum smart contracts',
    files: '.evm .bin, or the bytecode as text',
    gives: 'Solidity-like source.',
    without: 'the instructions and the well-known function names are listed.',
    tools: ['heimdall'],
    recommended: false,
  },
];

export type ToolState =
  /** A copy the user installed is used. */
  | 'yours'
  /** Downloaded, in the version this release is pinned to. */
  | 'installed'
  /** Downloaded and used, but this release is pinned to another version. */
  | 'outdated'
  /** Not there, and can be downloaded. */
  | 'missing'
  /** Neither found nor downloadable here; `reason` says why. */
  | 'unavailable';

/** One tool on this computer. */
export interface SetupTool extends ToolFacts {
  key: string;
  state: ToolState;
  /** The manifest id, when Decompilator can download it here. */
  id?: string | undefined;
  /** The copy in use. */
  version?: string | undefined;
  path?: string | undefined;
  /** How that copy was found: "PATH", "JAVA_HOME", "setting decompilator.java.path"... */
  source?: string | undefined;
  /** Why it is unavailable. */
  reason?: string | undefined;
  homepage?: string | undefined;
  download?: { version: string; size: number; url: string; license: string; sha256: string } | undefined;
  /** Its makers publish no file for this platform, so this repository's CI builds it from their source. */
  builtHere: boolean;
  /** Bytes of the downloaded copy; 0 when there is none. */
  sizeOnDisk: number;
}

const OWN_BUILDS = 'https://github.com/r-spring/decompilator/releases/download/tools-';

/** The rows of status.ts with the plain-words facts and the manifest's details. */
export function describeTools(rows: readonly ToolRow[], manager: Pick<ToolchainManager, 'entry' | 'download'>): SetupTool[] {
  return rows.map((row) => {
    const facts = FACTS[row.key] ?? { name: row.label, does: `For ${row.usedFor}.`, madeBy: 'its own project' };
    const pin = row.managedId ? manager.download(row.managedId) : undefined;
    const lookup = row.lookup;
    const outdated = row.installed !== undefined && !row.current && row.download !== undefined;
    const state: ToolState = lookup.found ? (!lookup.tool.managed ? 'yours' : outdated ? 'outdated' : 'installed') : lookup.download ? 'missing' : 'unavailable';
    return {
      ...facts,
      key: row.key,
      state,
      id: row.download ? row.managedId : undefined,
      version: lookup.found ? lookup.tool.version : undefined,
      path: lookup.found ? lookup.tool.path : undefined,
      source: lookup.found ? lookup.tool.source : undefined,
      reason: lookup.found ? undefined : lookup.reason,
      homepage: row.managedId ? manager.entry(row.managedId)?.homepage : undefined,
      download: row.download && pin ? { version: row.download.version, size: row.download.size, url: row.download.url, license: row.download.license, sha256: pin.sha256 } : undefined,
      builtHere: pin?.url.startsWith(OWN_BUILDS) ?? false,
      sizeOnDisk: row.installed ? row.sizeOnDisk : 0,
    };
  });
}

/** Whether ticking it would download something. */
export function canInstall(t: SetupTool): t is SetupTool & { id: string; download: NonNullable<SetupTool['download']> } {
  return t.id !== undefined && t.download !== undefined && (t.state === 'missing' || t.state === 'outdated');
}

export type QuickChoice = 'recommended' | 'everything' | 'nothing';

/** What the buttons "Recommended", "Everything" and "Nothing" tick. Updates count as recommended. */
export function quickChoice(tools: readonly SetupTool[], which: QuickChoice): Set<string> {
  if (which === 'nothing') return new Set();
  const wanted = new Set(PACKS.filter((p) => which === 'everything' || p.recommended).flatMap((p) => p.tools));
  return new Set(tools.filter((t) => canInstall(t) && (wanted.has(t.key) || t.state === 'outdated')).map((t) => t.key));
}

/** What is ticked when the page opens: the recommended tools at first, later only updates, so "no" stays "no". */
export function defaultChoice(tools: readonly SetupTool[]): Set<string> {
  if (!tools.some((t) => t.sizeOnDisk > 0)) return quickChoice(tools, 'recommended');
  return new Set(tools.filter((t) => t.state === 'outdated').map((t) => t.key));
}

export interface PlanItem {
  key: string;
  /** The manifest id. */
  id: string;
  name: string;
  size: number;
  /** Names of the tools that need it, when it was not chosen but comes along. */
  neededBy: string[];
}

/** What "Install" downloads for a choice: the ticked tools, and what they need that is not on this computer. */
export function planInstall(tools: readonly SetupTool[], chosen: ReadonlySet<string>): PlanItem[] {
  const byKey = new Map(tools.map((t) => [t.key, t]));
  const along = new Map<string, Set<string>>();
  const bring = (t: SetupTool): void => {
    for (const key of t.needs ?? []) {
      const need = byKey.get(key);
      if (!need) continue;
      if (need.state === 'missing' && canInstall(need) && !chosen.has(key)) along.set(key, (along.get(key) ?? new Set()).add(t.name));
      bring(need);
    }
  };
  for (const t of tools) if (chosen.has(t.key) && canInstall(t)) bring(t);
  // The development kit is a Java too: with it, the smaller runtime is not needed.
  const java = along.get('java');
  if (java && along.has('jdk')) {
    along.set('jdk', new Set([...(along.get('jdk') ?? []), ...java]));
    along.delete('java');
  }
  const plan: PlanItem[] = [];
  for (const t of tools) {
    if (!canInstall(t) || (!chosen.has(t.key) && !along.has(t.key))) continue;
    plan.push({ key: t.key, id: t.id, name: t.name, size: t.download.size, neededBy: [...(along.get(t.key) ?? [])] });
  }
  return plan;
}

/** One tool being installed. */
export interface Job {
  state: 'waiting' | 'downloading' | 'unpacking' | 'done' | 'failed' | 'cancelled';
  received: number;
  total: number;
  /** Why it failed. */
  error?: string | undefined;
}

export type Jobs = ReadonlyMap<string, Job>;

export interface RunInstallsOptions {
  signal: AbortSignal;
  /** Installs at the same time. */
  parallel?: number | undefined;
  onChange?: ((jobs: Jobs) => void) | undefined;
}

/**
 * Installs a plan, a few tools at a time. One that fails does not stop the others, and
 * cancelling keeps what is already installed. Never rejects: the jobs say what happened.
 */
export async function runInstalls(plan: readonly PlanItem[], install: (id: string, opts: InstallOptions) => Promise<unknown>, opts: RunInstallsOptions): Promise<Jobs> {
  const jobs = new Map<string, Job>(plan.map((p) => [p.key, { state: 'waiting', received: 0, total: p.size }]));
  const set = (item: PlanItem, change: Partial<Job>): void => {
    jobs.set(item.key, { state: 'waiting', received: 0, total: item.size, ...jobs.get(item.key), ...change });
    opts.onChange?.(jobs);
  };
  const queue = [...plan];
  const work = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      const current = item;
      if (opts.signal.aborted) {
        set(current, { state: 'cancelled' });
        continue;
      }
      try {
        await install(current.id, {
          signal: opts.signal,
          onStep: (s) => set(current, s.step === 'downloading' ? { state: 'downloading', received: s.received, total: s.total } : { state: s.step }),
        });
        set(current, { state: 'done' });
      } catch (err) {
        set(current, opts.signal.aborted ? { state: 'cancelled' } : { state: 'failed', error: errorMessage(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.parallel ?? 3, plan.length) }, work));
  return jobs;
}
