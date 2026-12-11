/**
 * The toolchain manager downloads + caches third-party tool binaries on first use.
 * The manifest below is the source of truth. Tools that require a user-supplied
 * install (Ghidra, IDA Pro, Binary Ninja, JDK, Python interpreter) are NOT here;
 * those are resolved via settings + `which`.
 */

export type Platform = 'win32-x64' | 'darwin-x64' | 'darwin-arm64' | 'linux-x64' | 'linux-arm64';

export interface ToolDownload {
  url: string;
  sha256: string;
  /** Optional: path inside the archive to extract (relative). */
  archivePath?: string;
  /** Archive type for extraction. */
  archive: 'zip' | 'tar.gz' | 'tar.xz' | 'none';
  /** Relative path to the executable inside the extracted tree. */
  executable: string;
}

export interface ToolManifestEntry {
  id: string;
  displayName: string;
  /** Per-platform download. */
  downloads: Partial<Record<Platform, ToolDownload>>;
  /** Optional: command-line marker we can run with `--version` to verify a successful install. */
  versionArg?: string;
  /** Upstream homepage / repo for attribution. */
  homepage: string;
  license: string;
}

export type ToolManifest = Record<string, ToolManifestEntry>;
