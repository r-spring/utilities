import * as path from 'node:path';
import type { DetectionReport, FormatMatch, Handler } from './types.js';

/**
 * Which files found inside another file are worth decompiling in turn.
 *
 * Two steps, cheapest first: the name and size alone (images, fonts, translations,
 * text, source code, runtime libraries...), then the detected format and whether a
 * handler can do something useful with it. Everything skipped is counted by reason, so
 * the run can say what it left alone.
 */

export const SKIP_LABELS: Readonly<Record<string, string>> = {
  tiny: 'files too small to hold code',
  image: 'images',
  font: 'fonts',
  media: 'audio and video',
  text: 'text, documents and data files',
  locale: 'translations and locale files',
  'source-map': 'source maps (read by the JavaScript step)',
  source: 'source code (already readable)',
  readable: 'readable JavaScript',
  certificate: 'certificates and signatures',
  symbols: 'debug symbols',
  database: 'databases',
  dependency: 'third-party packages (node_modules)',
  runtime: 'runtime and framework files (.NET, Chromium, Python, C and C++ runtimes)',
  uninstaller: 'uninstallers',
  native: 'native code (set "decompilator.deep.decompileNativeCode" to send it to Ghidra)',
  unknown: 'formats no handler takes',
  link: 'symbolic links',
  'layer-limit': 'files over the per-layer limit',
  'depth-limit': 'files below the depth limit',
  'scan-limit': 'files over the scan limit',
};

const set = (s: string): ReadonlySet<string> => new Set(s.split(' '));

const IMAGE = set('.png .jpg .jpeg .gif .bmp .ico .icns .svg .svgz .webp .tif .tiff .cur .ani .psd .xcf .tga .dds .heic .avif');
const FONT = set('.ttf .otf .ttc .woff .woff2 .eot .fon .fnt .pfb');
const MEDIA = set('.mp3 .wav .ogg .oga .flac .m4a .aac .wma .opus .mp4 .m4v .webm .avi .mov .mkv .wmv .flv .mid .midi');
const TEXT = set(
  '.txt .md .markdown .rst .adoc .html .htm .xhtml .css .scss .less .xml .xsd .xsl .xslt .dtd .json .jsonc .json5 .yaml .yml .toml .ini .cfg .conf .config .properties .csv .tsv .log .rtf .pdf .doc .docx .xls .xlsx .ppt .pptx .odt .ods .chm .man .1 .plist .manifest .resx .nfo .diz .sha1 .sha256 .sha512 .md5 .asc .lock .gitignore .npmignore .editorconfig .pom .gradle .tld',
);
const TEXT_NAMES = /^(license|licence|copying|notice|readme|authors|contributors|changelog|changes|history|news|version|third[-_]party[-_]notices|patents|install|todo|makefile|dockerfile|procfile)(\.[a-z0-9]+)?$/i;
const LOCALE = set('.mo .po .pot .qm .ftl .strings .stringsdict');
const SOURCE = set(
  '.py .pyi .pyw .java .kt .kts .scala .groovy .cs .vb .fs .fsx .c .h .cc .cpp .cxx .hpp .hh .hxx .m .mm .swift .go .rs .ts .tsx .mts .cts .jsx .vue .svelte .rb .php .pl .pm .lua .r .dart .sh .bash .zsh .fish .bat .cmd .ps1 .psm1 .psd1 .vbs .sql .proto .graphql .gql .d.ts .coffee .elm .ex .exs .erl .hs .ml .nim .zig .v .sv .vhd',
);
const CERT = set('.pem .crt .cer .der .p7b .p7c .p7s .p12 .pfx .key .pub .sig .gpg .cat .spc');
const SYMBOLS = set('.pdb .dbg .mdb .dsym .debug .sym');
const DATABASE = set('.db .sqlite .sqlite3 .ldb .mdf .ldf .accdb .realm');

/** Files a program ships that are not its own code. */
const RUNTIME_NAMES: readonly RegExp[] = [
  // .NET framework and runtime assemblies.
  /^(system|microsoft|mscorlib|netstandard|windowsbase|presentationcore|presentationframework|reachframework|uiautomation\w*|accessibility|directwriteforwarder|clrjit|coreclr|hostfxr|hostpolicy|mscordaccore|mscordbi|mscorrc|clrcompression|clretwrc|createdump)\b[\w.-]*\.(dll|so|dylib|exe)$/i,
  // Chromium and Electron runtime files.
  /\.pak$/i,
  /^(icudtl\.dat|v8_context_snapshot\.bin|snapshot_blob\.bin|v8_context_snapshot\.[\w-]+\.bin|libegl\.dll|libglesv2\.dll|ffmpeg\.dll|libffmpeg\.(so|dylib)|d3dcompiler_47\.dll|vk_swiftshader\.dll|libvk_swiftshader\.(so|dylib)|vk_swiftshader_icd\.json|vulkan-1\.dll|libvulkan\.so\.1|chrome-sandbox|chrome_crashpad_handler|crashpad_handler|chrome_\d+_percent\.pak|squirrel\.exe|update\.exe|elevate\.exe)$/i,
  // Python runtime files bundled with apps.
  /^(python\d*|pythonw|libpython[\d.]*)(\.dll|\.so[\d.]*|\.dylib)$/i,
  /^base_library\.zip$/i,
  // C and C++ runtimes, common system libraries.
  /^(vcruntime\d+(_\d)?|msvcp\d+(_\w+)?|msvcr\d+|concrt\d+|vccorlib\d+|ucrtbase|api-ms-win-[\w-]+|libgcc_s[\w-]*|libstdc\+\+[\w-]*|libwinpthread[\w-]*|libssl[\w.-]*|libcrypto[\w.-]*|libffi[\w.-]*|zlib1|libz[\w.-]*|sqlite3|tcl\d+t?|tk\d+t?|libbz2[\w.-]*|liblzma[\w.-]*|libexpat[\w.-]*)(\.dll|\.so[\d.]*|\.dylib)?$/i,
  // Qt.
  /^(qt[56][\w]*|libqt[56][\w.]*)\.(dll|so[\d.]*|dylib)$/i,
];

const UNINSTALLER = /^(unins\d{3}|uninstall[\w .-]*|uninst[\w-]*)\.exe$/i;

/** A reason to skip a file found by scanning, from its path and size alone; undefined to look further. */
export function skipByName(relPath: string, size: number): string | undefined {
  const lower = relPath.toLowerCase().replace(/\\/g, '/');
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  const ext = path.posix.extname(base);
  if (size < 32) return 'tiny';
  if (/(^|\/)node_modules\//.test(lower)) return 'dependency';
  if (base.endsWith('.d.ts')) return 'source';
  if (IMAGE.has(ext)) return 'image';
  if (FONT.has(ext)) return 'font';
  if (MEDIA.has(ext)) return 'media';
  if (ext === '.map') return 'source-map';
  if (LOCALE.has(ext) || /(^|\/)locales?\/[^/]+$/.test(lower) || /\.lproj\//.test(lower)) return 'locale';
  if (SOURCE.has(ext)) return 'source';
  if (CERT.has(ext)) return 'certificate';
  if (SYMBOLS.has(ext)) return 'symbols';
  if (DATABASE.has(ext)) return 'database';
  if (TEXT.has(ext) || TEXT_NAMES.test(base)) return 'text';
  if (UNINSTALLER.test(base)) return 'uninstaller';
  if (RUNTIME_NAMES.some((re) => re.test(base))) return 'runtime';
  return undefined;
}

export interface CandidateLike {
  handler: Handler;
  format: FormatMatch;
}

/**
 * Whether a detected file found inside another one should be decompiled, given the
 * handlers that would take it. `allowNative` lets native-code decompilers (Ghidra) take it.
 */
export function judgeReport(
  report: DetectionReport,
  candidates: readonly CandidateLike[],
  opts: { allowNative: boolean },
): { follow: true; candidates: CandidateLike[] } | { follow: false; reason: string } {
  const top = report.matches[0];
  // Plain, readable JavaScript without a source map is already the best it gets.
  if (top?.id === 'javascript' && top.details['sourceMap'] === undefined) return { follow: false, reason: 'readable' };
  if (!top || candidates.length === 0) return { follow: false, reason: 'unknown' };
  // An Electron program next to its app.asar: the asar is found and opened on its own.
  const usable = candidates.filter((c) => c.format.id !== 'electron-app' && (opts.allowNative || !c.handler.nativeCode));
  if (usable.length === 0) return { follow: false, reason: candidates.some((c) => c.handler.nativeCode) ? 'native' : 'unknown' };
  return { follow: true, candidates: usable };
}

/** Earlier is more interesting: code and bytecode, then containers, then the rest. */
export function interestRank(formatId: string | undefined): number {
  if (!formatId) return 9;
  if (
    [
      'dotnet-assembly',
      'dotnet-bundle',
      'java-jar',
      'java-war',
      'android-apk',
      'android-aab',
      'dex',
      'java-class',
      'pyinstaller',
      'pyc',
      'asar',
      'javascript-bundle',
      'javascript-obfuscated',
      'javascript-minified',
      'javascript-metro',
      'wasm',
      'upx-packed',
      'lua-bytecode',
      'luajit-bytecode',
      'evm-bytecode',
      'swf',
      'autoit-script',
      'dotnet-obfuscated',
    ].includes(formatId)
  ) {
    return 0;
  }
  if (
    ['zip', 'crx', 'vsix', 'nuget', 'msix', 'xpi', 'webextension', '7z', 'rar', 'cab', 'msi', 'nsis-installer', 'inno-installer', 'gzip', 'bzip2', 'xz', 'zstd', 'tar', 'iso9660', 'deb', 'rpm', 'cpio', 'squashfs', 'wix-burn'].includes(formatId)
  ) {
    return 1;
  }
  return 2;
}
