/**
 * Tools Decompilator can download on demand. Every download is pinned: URL, SHA-256
 * and size. A copy the user installed (found through settings, environment variables
 * and PATH) is always preferred.
 */

export type Platform = 'win32-x64' | 'darwin-x64' | 'darwin-arm64' | 'linux-x64' | 'linux-arm64';

export const PLATFORMS: readonly Platform[] = ['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];

export interface ToolDownload {
  url: string;
  /** Lower-case hex SHA-256 of the downloaded file. Always checked. */
  sha256: string;
  /** Exact size in bytes. A download that is larger or smaller is refused. */
  size: number;
  /**
   * `none`: the file is used as is (a JAR). `zip`, `tar.gz` and `tar.xz` are unpacked
   * with the built-in readers. `7z`: a 7-Zip archive or self-extractor, unpacked by
   * the manifest tool named in `extractWith` (7-Zip's own 7zr), itself pinned.
   */
  archive: 'zip' | 'tar.gz' | 'tar.xz' | '7z' | 'none';
  /** For `archive: '7z'`: the id of the pinned tool that unpacks it. */
  extractWith?: string | undefined;
  /** Leading folders to drop when unpacking (like `tar --strip-components`). */
  strip?: number | undefined;
  /** Only unpack entries under this folder (after `strip`), e.g. `tools/any/win-x64/`. */
  only?: string | undefined;
  /** The main file, relative to the install folder, "/" separated. Marked executable on POSIX. */
  entry: string;
  /** More files to mark executable on POSIX (relative, "/" separated). Mode bits from tar are kept anyway. */
  executables?: readonly string[] | undefined;
}

export interface ToolManifestEntry {
  id: string;
  /** Short name for messages, e.g. "JADX". */
  name: string;
  /** Version that is pinned, e.g. "1.5.7". */
  version: string;
  /** One line: what Decompilator uses it for. */
  purpose: string;
  homepage: string;
  /** SPDX expression. */
  license: string;
  downloads: Partial<Record<Platform, ToolDownload>>;
  /** The lowest Java version the tool runs on, when it runs on Java (Ghidra). */
  javaMin?: number | undefined;
}

export type ToolManifest = Readonly<Record<string, ToolManifestEntry>>;
