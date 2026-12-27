import { formatBytes } from '../util/bytes.js';
import type { DownloadInfo, InstalledTool } from './manager.js';
import { DECOMPILER_JAVA_MIN, ILSPY_DOTNET_MIN, hasLargeDownload, type Lookup, type Toolbox } from './toolbox.js';
import { bytecodeToolSpecs, lookupManagedTool } from './bytecodeTools.js';

/** One tool in "Decompilator: Manage Tools". */
export interface ToolRow {
  key: string;
  label: string;
  usedFor: string;
  lookup: Lookup;
  /** The manifest id Decompilator can download for this row. */
  managedId?: string | undefined;
  /** The pinned download for this platform. */
  download?: DownloadInfo | undefined;
  /** The downloaded copy, when there is one. */
  installed?: InstalledTool | undefined;
  /** The downloaded copy is the pinned version. */
  current: boolean;
  /** Bytes the downloaded copy uses. */
  sizeOnDisk: number;
}

/** Every tool Decompilator uses, where it was found, and what can be downloaded. */
export async function toolRows(toolbox: Toolbox): Promise<ToolRow[]> {
  const manager = toolbox.manager;
  const ghidra = await toolbox.lookupGhidra();
  const ilspy = await toolbox.lookupIlspy();
  const ghidraJava = toolbox.ghidraJavaMin(ghidra);
  const specs: { key: string; label: string; usedFor: string; managedId?: string; lookup: () => Promise<Lookup> }[] = [
    { key: 'java', label: `Java ${DECOMPILER_JAVA_MIN}+`, usedFor: 'JADX, Vineflower and CFR', managedId: 'temurin-jre', lookup: () => toolbox.lookupJava(DECOMPILER_JAVA_MIN) },
    { key: 'jadx', label: 'JADX', usedFor: 'Android (APK, AAB, DEX) and Java', managedId: 'jadx', lookup: () => toolbox.lookupJar('jadx') },
    { key: 'vineflower', label: 'Vineflower', usedFor: 'Java (JAR, class)', managedId: 'vineflower', lookup: () => toolbox.lookupJar('vineflower') },
    { key: 'cfr', label: 'CFR', usedFor: 'Java, when Vineflower fails', managedId: 'cfr', lookup: () => toolbox.lookupJar('cfr') },
    { key: 'ilspycmd', label: 'ilspycmd (ILSpy)', usedFor: '.NET assemblies and single-file apps', managedId: 'ilspycmd', lookup: () => Promise.resolve(ilspy) },
  ];
  if (toolbox.ilspyNeedsDotnet(ilspy)) {
    specs.push({ key: 'dotnet', label: `.NET ${ILSPY_DOTNET_MIN} runtime`, usedFor: 'ilspycmd on this platform', managedId: 'dotnet-runtime', lookup: () => toolbox.lookupDotnet(ILSPY_DOTNET_MIN) });
  }
  specs.push(
    {
      key: 'decompilator-rs',
      label: 'Decompilator-RS (Verified Rust engine)',
      usedFor: 'Verified Rust static analysis, AI model scanning, Electron fuses, Godot PCK, SQLite, JS graphs and diffing',
      managedId: 'decompilator-rs',
      lookup: () => toolbox.lookupProgram('decompilator-rs'),
    },
    { key: 'wabt', label: 'WABT', usedFor: 'WebAssembly', managedId: 'wabt', lookup: () => toolbox.lookupWabt() },
    { key: '7zip', label: '7-Zip', usedFor: 'installers (NSIS, MSI), disk images, RAR, 7z, CAB and compressed files', managedId: '7zip', lookup: () => toolbox.lookupProgram('7zip') },
    { key: 'upx', label: 'UPX', usedFor: 'programs packed with UPX', managedId: 'upx', lookup: () => toolbox.lookupProgram('upx') },
    ...(toolbox.platform === 'win32-x64'
      ? [{ key: 'innounp', label: 'innounp', usedFor: 'Inno Setup installers', managedId: 'innounp', lookup: () => toolbox.lookupProgram('innounp') }]
      : []),
    { key: 'innoextract', label: 'innoextract', usedFor: 'Inno Setup installers made with 6.1 or older', managedId: 'innoextract', lookup: () => toolbox.lookupProgram('innoextract') },
    ...(toolbox.platform === 'win32-x64'
      ? [{ key: 'lessmsi', label: 'lessmsi', usedFor: 'Windows Installer (MSI) packages', managedId: 'lessmsi', lookup: () => toolbox.lookupProgram('lessmsi') }]
      : []),
    { key: 'pycdc', label: 'pycdc (Decompyle++)', usedFor: 'Python bytecode (.pyc), including PyInstaller apps', managedId: 'pycdc', lookup: () => toolbox.lookupProgram('pycdc') },
    ...bytecodeToolSpecs(toolbox),
    { key: 'cpp2il', label: 'Cpp2IL', usedFor: 'Unity IL2CPP games', managedId: 'cpp2il', lookup: () => lookupManagedTool(toolbox, { id: 'cpp2il', name: 'Cpp2IL', usedFor: 'Unity IL2CPP games' }) },
    { key: 'ghidra', label: 'Ghidra', usedFor: 'native programs (EXE, DLL, ELF, Mach-O)', managedId: 'ghidra', lookup: () => Promise.resolve(ghidra) },
    {
      key: 'jdk',
      label: `Java development kit ${ghidraJava}+`,
      usedFor: 'Ghidra',
      managedId: 'temurin-jdk',
      lookup: () => toolbox.lookupJava(ghidraJava, true),
    },
  );

  const rows: ToolRow[] = [];
  for (const s of specs) {
    const installed = s.managedId && manager ? await manager.installed(s.managedId) : undefined;
    rows.push({
      key: s.key,
      label: s.label,
      usedFor: s.usedFor,
      lookup: await s.lookup(),
      managedId: s.managedId,
      download: s.managedId ? manager?.downloadInfo(s.managedId) : undefined,
      installed,
      current: s.managedId && manager && installed ? await manager.isCurrent(s.managedId) : false,
      sizeOnDisk: s.managedId && manager && installed ? await manager.sizeOnDisk(s.managedId) : 0,
    });
  }
  return rows;
}

/** A one-line status and a longer detail for a row. */
export function describeRow(row: ToolRow): { status: string; detail: string } {
  const l = row.lookup;
  const extra: string[] = [];
  if (row.installed && !row.current && row.download) extra.push(`update available: ${row.installed.version} → ${row.download.version}`);
  if (row.installed && l.found && !l.tool.managed) extra.push(`a downloaded copy (${formatBytes(row.sizeOnDisk)}) is also kept`);
  const tail = extra.length > 0 ? `; ${extra.join('; ')}` : '';
  if (l.found) {
    const version = l.tool.version ? `${l.tool.version}, ` : '';
    const where = l.tool.managed ? `downloaded (${formatBytes(row.sizeOnDisk)})` : `from ${l.tool.source}`;
    return { status: `${version}${where}${tail}`, detail: `For ${row.usedFor}. ${l.tool.path}` };
  }
  if (l.download) {
    const when = hasLargeDownload([l.download]) ? 'downloads on first use, after asking' : 'downloads on first use';
    return {
      status: `not installed; ${when} (${formatBytes(l.download.size)} from ${l.download.host})${tail}`,
      detail: `For ${row.usedFor}. ${l.download.name} ${l.download.version}, ${l.download.license}.`,
    };
  }
  return { status: `not available${tail}`, detail: `For ${row.usedFor}. ${l.reason}` };
}
