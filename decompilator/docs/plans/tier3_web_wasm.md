# Tier-3 implementation plan — Web / browser extensions / WASM / Electron

> **Verification policy.** Every fact below was checked against a live source on
> 2026-05-17. Inline citations point to: chromium gitiles, the `gh release view`
> JSON for each upstream repo, Context7-fetched llms.txt for npm libs, Microsoft
> Learn docs, and the upstream `*.1.html` man pages for the WABT/binaryen
> CLIs. `[VERIFY: …]` markers flag the small set of facts that could not be
> resolved through a live source and need a manual once-over before code lands.

This tier covers everything that ships an application as a ZIP-like container
or as a WebAssembly module. The work here is **pure unpack / pretty-print** —
none of it does real decompilation in the Tier-1/Tier-2 sense. The deliverables
are aimed at giving the user a *browsable virtual filesystem* with one
sensibly-chosen file open on success.

---

## 1. Decision summary

| FormatId          | Primary handler                        | Fallback                              |
|-------------------|----------------------------------------|---------------------------------------|
| `crx`             | `crx-extract` (in-proc)                | n/a                                   |
| `xpi`             | `zip-extract` (in-proc, fflate)        | n/a                                   |
| `vsix`            | `zip-extract` (in-proc, fflate)        | n/a                                   |
| `msix` / `appx`   | `zip-extract` (in-proc, fflate)        | n/a                                   |
| `nex`             | `crx-extract` (CRX3-derived)           | n/a                                   |
| `asar`            | `electron-asar` (in-proc, @electron/asar) | n/a                                |
| `wasm` (core)     | `wasm-decompile` (wabt)                | `wasm-objdump`, then `wasm-dis`       |
| `wasm` (component-model) | `wasm-tools` (`print` + `component wit`) | `wasm-decompile` (fallback)    |
| Tauri frontend    | Tier 1 PE handler — extracts embedded WebView2 resources from .rsrc | n/a |
| NW.js binary      | Tier 1 PE handler — locates appended ZIP via trailing EOCD scan      | n/a |

Tauri / NW.js are deliberately *not* handlers in this tier — they are PE
executables with payload appended, and the PE pipeline already knows how to
slice resources. We document them here only so the reader knows where they
live.

---

## 2. CRX3 layout — annotated, validated against the chromium source

The CRX3 binary layout was fetched live from
`chromium/src/+/HEAD/components/crx_file/crx3.proto` and
`crx_file.h`. Both are decoded below verbatim.

### 2.1 The magic and the header constants — from `crx_file.h`

```
kCrxFileHeaderMagic     = "Cr24"   // 43 72 32 34
kCrxDiffFileHeaderMagic = "CrOD"   // 43 72 4F 44   ← also accepted (delta CRX)
kSignatureContext       = "CRX3 SignedData\x00"
```

Source: `https://chromium.googlesource.com/chromium/src/+/lkgr/components/crx_file/crx_file.h`
(fetched 2026-05-17 via `?format=TEXT`).

### 2.2 The CRX3 byte layout — from `crx3.proto` header comment

```
[4 octets] : "Cr24"                          — magic
[4 octets] : u32 LE version (= 3)
[4 octets] : u32 LE N — length of CrxFileHeader
[N octets] : CrxFileHeader (protobuf — opaque to us)
[M octets] : the ZIP archive (standard PKZIP)
```

Source (verbatim header comment): `chromium/src/+/HEAD/components/crx_file/crx3.proto`.

### 2.3 The CRX2 byte layout — chromium dropped this in HEAD, so we cite the legacy spec

Chromium has *removed* `crx2_file.h` from HEAD entirely; the directory listing
at `components/crx_file/` no longer contains a CRX2 file, and the README states
the format "is described in more detail in `crx3.proto`". The CRX2 layout is
however still in use in millions of pre-2018 `.crx` files in the wild, so we
keep accepting it. Layout per the original Vanderbilt mirror of the Chrome
extension docs (which mirrored Google's now-deleted CRX2 spec page):

```
[4 octets] : "Cr24"                          — magic
[4 octets] : u32 LE version (= 2)
[4 octets] : u32 LE public_key_length        — 162 typical
[4 octets] : u32 LE signature_length         — 128 typical
[public_key_length octets] : RSA public key (DER SubjectPublicKeyInfo)
[signature_length octets]  : RSA signature
[M octets] : the ZIP archive (standard PKZIP)
```

Source: `www.dre.vanderbilt.edu/~schmidt/android/android-4.0/external/chromium/chrome/common/extensions/docs/crx.html`,
cross-checked against the 62.0.3178.1-era chromium docs template at
`chromium.googlesource.com/.../docs/templates/articles/crx.html`. The existing
handler at `src/handlers/crx-extract.ts` matches these offsets exactly.

### 2.4 CRX diff archives (`CrOD` magic) — out of scope

Diff archives carry the bsdiff/courgette patch of one CRX over another. They
are produced only by the Chrome Web Store's auto-update pipeline and have no
ZIP payload — the patch payload is binary. We **detect** them (different magic)
and return `'failed: CRX diff archive — patch format, not a standalone
extension'` rather than try to unpack.

### 2.5 The .nex (Edge legacy) format

NEX = CRX3 with a different file extension. The Microsoft Edge legacy
distribution channel renamed the extension; the bytes are identical. The
handler accepts `nex` simply by registering the format id.

---

## 3. Per-tool dossiers

### 3.1 wabt — `wasm-decompile`, `wasm2wat`, `wasm-objdump`

| field      | value                                                                                                                                                                          |
|------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| repo       | github.com/WebAssembly/wabt                                                                                                                                                    |
| version    | **1.0.41** (tag `1.0.41`, published 2026-05-07; `gh release view --repo WebAssembly/wabt --json …`)                                                                            |
| Win asset  | `https://github.com/WebAssembly/wabt/releases/download/1.0.41/wabt-1.0.41-windows-x64.tar.gz`                                                                                  |
| Win sha256 | `37285ec7244384ffd382841f93fd23335aae846c92016a132d765c60f27a2f31` (per release JSON `digest` field; verifiable via the sidecar `.sha256` file at the same URL + `.sha256`)    |
| size       | 5 410 214 bytes                                                                                                                                                                |
| license    | Apache-2.0 (per LICENSE in repo)                                                                                                                                               |
| bundleable | yes — fully redistributable                                                                                                                                                    |

CLI synopsis (verified against the upstream man pages at
`webassembly.github.io/wabt/doc/`):

```
wasm-decompile [options] file.wasm [-o out.dcmp]
wasm2wat       [options] file.wasm [-o out.wat]
wasm-objdump   [options] file.wasm   # -d disasm, -x details, -h headers, -s raw, -j SECTION
```

Notable flag for our use: `wasm-decompile --enable-all` enables every proposal
WABT supports (GC, exception-handling, threads, tail-call, function-references,
memory64, multi-memory, extended-const, custom-page-sizes). The man page
explicitly lists `--enable-all`. We always pass it because we have no idea
which proposals a random wasm file uses.

### 3.2 wasm-tools (bytecodealliance) — Component Model + `print`

| field      | value                                                                                                                                                                          |
|------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| repo       | github.com/bytecodealliance/wasm-tools                                                                                                                                         |
| version    | **v1.249.0** (published 2026-05-15; verified via `gh release view --repo bytecodealliance/wasm-tools --json …`)                                                                |
| Win asset  | `https://github.com/bytecodealliance/wasm-tools/releases/download/v1.249.0/wasm-tools-1.249.0-x86_64-windows.zip`                                                              |
| Win sha256 | `37803b65dccdfe8fb25c3468ce763bbb5676bc4306ca8cb1f4881946fa58bdf4` (from release `digest`; size 4 622 847 B)                                                                  |
| arm64-win  | `…-aarch64-windows.zip` — sha256 `3c225ed3b686ed1e8e94aeda69983a80b642da804ed5d2fac81899b89735ebec`                                                                            |
| license    | Apache-2.0 WITH LLVM-exception (per repo LICENSE)                                                                                                                              |
| bundleable | yes                                                                                                                                                                            |

CLI subcommands we use (verified against current README at
`github.com/bytecodealliance/wasm-tools/blob/main/README.md`):

```
wasm-tools print <in.wasm>            -o out.wat        # binary → text (WAT)
wasm-tools print <in.wasm> -t          -o out.wat        # explicit text mode (same)
wasm-tools component wit <in.wasm>     -o out.wit        # extract WIT IDL
wasm-tools component wit <in.wasm> --json -o out.json    # WIT-as-JSON (useful for tooling)
wasm-tools validate <in.wasm> --features all             # validate, accept every proposal
```

The `wasm-tools component embed` subcommand exists (we saw the entry in the
README) but its detailed flags weren't returned — we don't use it for
decompile and don't need to document it. `[VERIFY: wasm-tools component embed
flag set — not needed for decompile path but worth a once-over if the user
asks for it]`

### 3.3 binaryen — `wasm-dis`, `wasm-opt`

| field      | value                                                                                                                                                                          |
|------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| repo       | github.com/WebAssembly/binaryen                                                                                                                                                |
| version    | **version_129** (published 2026-04-01; `gh release view --repo WebAssembly/binaryen --json …`)                                                                                 |
| Win asset  | `https://github.com/WebAssembly/binaryen/releases/download/version_129/binaryen-version_129-x86_64-windows.tar.gz`                                                            |
| Win sha256 | `1405d2f51377859ccf5fcd2c59c0a8c5756373e691ca0eeb5219f646b743e3aa` (size 80 848 810 B — note this is **80 MB** — see pre-flight note)                                          |
| arm64-win  | `…-arm64-windows.tar.gz` sha256 `40db97baf6aa7c0d9d105a5745572a7a92ed345358b86ecf59f5410e9b2a856e`                                                                              |
| license    | Apache-2.0                                                                                                                                                                     |
| bundleable | yes — but large (80 MB Windows tarball, 116 MB Linux)                                                                                                                          |

CLI shape (verified against current binaryen README):

```
wasm-dis input.wasm -o output.wat      # disassemble to WAT (via Binaryen IR)
wasm-dis input.wasm -S                 # output to stdout (alias)
```

We register binaryen `wasm-dis` only as a **second fallback** behind wabt's
`wasm2wat`. Reason: wasm-dis routes through Binaryen IR, which means it
*normalises* instructions (folding, renaming) — useful for analysis but
slightly less faithful than `wasm2wat`. wabt's tools "aim for full fidelity and
1:1 round-trips with no changes to instructions" (wabt README, verbatim).

### 3.4 @electron/asar — Electron .asar extractor

| field      | value                                                                                                                                                                          |
|------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| npm pkg    | `@electron/asar`                                                                                                                                                               |
| version    | **4.2.0** (verified `npm view @electron/asar version`)                                                                                                                         |
| tarball    | `https://registry.npmjs.org/@electron/asar/-/asar-4.2.0.tgz`                                                                                                                  |
| license    | MIT                                                                                                                                                                            |
| bundleable | yes — pure-JS, no native deps                                                                                                                                                  |

API surface in 4.x (verified against Context7-fetched `electron/asar`
llms.txt):

```typescript
// SYNCHRONOUS (returns void / value, NOT a Promise):
function extractAll(archivePath: string, dest: string): void;
function extractFile(archivePath: string, filename: string, followLinks?: boolean): Buffer;
function listPackage(archivePath: string, options: { isPack: boolean }): string[];

// ASYNCHRONOUS (returns Promise<void>):
function createPackage(src: string, dest: string): Promise<void>;
function createPackageWithOptions(src: string, dest: string, options: object): Promise<void>;
```

**Critical confirmation** — `extractAll` is *synchronous* in 4.2.0, returning
`void`. The current handler at `src/handlers/electron-asar.ts` correctly
treats it as sync (the surrounding `await import('@electron/asar')` is async
purely because of dynamic-import ergonomics). No change needed there.

### 3.5 fflate — in-process ZIP

| field      | value                                                                                                                                                                          |
|------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| npm pkg    | `fflate`                                                                                                                                                                       |
| version    | **0.8.3** latest (verified `npm view fflate version`); project pinned at `^0.8.2` which auto-upgrades to `0.8.3`                                                              |
| license    | MIT                                                                                                                                                                            |
| bundleable | yes — small (~30 KB), zero native deps                                                                                                                                         |

API surface in 0.8.x (verified via Context7 `/101arrowz/fflate`):

```typescript
type Unzipped = Record<string, Uint8Array>;

interface UnzipOptions {
  filter?: (file: { name: string; size: number; originalSize: number }) => boolean;
}

function unzipSync(data: Uint8Array, opts?: UnzipOptions): Unzipped;
function unzip(data: Uint8Array, opts: UnzipOptions, cb: (err: Error | null, data: Unzipped) => void): () => void;
function strFromU8(d: Uint8Array, latin1?: boolean): string;
```

The sync path remains the documented one and continues to work for our ≤100 MB
target. The async `unzip` uses worker threads in Node and would be slightly
faster for large archives, but adds a worker-pool startup cost and would
complicate cancellation. We stick with `unzipSync`. No API change since 0.8.2.

### 3.6 twiggy — *do not use*

`github.com/AlexEne/twiggy` (formerly `rustwasm/twiggy`). The GitHub API now
reports `"archived": true` for the repo, and there has been no release in over
a year. It's a code-size profiler, not a decompiler, so it doesn't actually
overlap with our handler set — listing it here only to record the verification
result. **Decision: skip.**

---

## 4. Handler skeletons

### 4.1 `src/handlers/crx-extract.ts` — supersedes the existing file

The existing file is already correct after verification — offsets match the
live chromium spec exactly. The only changes are:

1. accept the `CrOD` diff magic with an explicit, friendly failure message
   (currently it returns "invalid magic" which is misleading);
2. add a `kind: 'failed'` if the trailing bytes are not a PK ZIP local header
   (this happens with truncated downloads — fail fast rather than throwing
   from fflate);
3. raise the `formats` list to also accept the `nex` format id.

```typescript
import * as fs from 'node:fs/promises';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { extractZipToMemfs } from './zip-based.js';
import { getLogger } from '../util/logger.js';

/**
 * CRX3 / CRX2 / NEX (Edge legacy) extractor.
 *
 * Verified against:
 *   chromium/src/+/HEAD/components/crx_file/crx3.proto       (CRX3 header)
 *   chromium/src/+/HEAD/components/crx_file/crx_file.h        (magic constants)
 *   www.dre.vanderbilt.edu/.../external/chromium/.../crx.html (legacy CRX2 spec)
 *
 * Layouts:
 *   CRX3: "Cr24" | u32 ver=3 | u32 N | <N bytes protobuf header> | <ZIP>
 *   CRX2: "Cr24" | u32 ver=2 | u32 keyLen | u32 sigLen | <key> | <sig> | <ZIP>
 *   CrOD: diff/delta archive — not a standalone extension, refuse.
 */
export class CrxExtractHandler implements Handler {
  readonly id = 'crx-extract';
  readonly displayName = 'Extract Chrome / Edge extension (.crx / .nex)';
  readonly formats = ['crx', 'nex'];
  readonly priority = 100;

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    ctx.progress.report({ message: 'reading CRX header…', increment: 5 });
    const data = await fs.readFile(ctx.uri.fsPath);

    if (data.length < 16) {
      return { kind: 'failed', message: 'file too small to be a CRX' };
    }

    const m0 = data[0], m1 = data[1], m2 = data[2], m3 = data[3];
    const isCr24 = m0 === 0x43 && m1 === 0x72 && m2 === 0x32 && m3 === 0x34;
    const isCrOD = m0 === 0x43 && m1 === 0x72 && m2 === 0x4f && m3 === 0x44;
    if (isCrOD) {
      return {
        kind: 'failed',
        message: 'CRX delta-update archive (CrOD magic) — patch format, not a standalone extension',
      };
    }
    if (!isCr24) {
      return { kind: 'failed', message: 'invalid magic — not a CRX archive' };
    }

    const version = readU32LE(data, 4);
    let zipStart: number;
    if (version === 3) {
      const headerLen = readU32LE(data, 8);
      zipStart = 12 + headerLen;
      logger.info(`crx3: headerLen=${headerLen}, zipStart=${zipStart}`);
    } else if (version === 2) {
      const pubKeyLen = readU32LE(data, 8);
      const sigLen = readU32LE(data, 12);
      zipStart = 16 + pubKeyLen + sigLen;
      logger.info(`crx2: pubKeyLen=${pubKeyLen}, sigLen=${sigLen}, zipStart=${zipStart}`);
    } else {
      return { kind: 'failed', message: `unsupported CRX version: ${version}` };
    }

    if (zipStart >= data.length) {
      return { kind: 'failed', message: 'CRX header exceeds file size — truncated archive?' };
    }

    // Sanity-check the next four bytes are a PK ZIP local file header.
    const z0 = data[zipStart], z1 = data[zipStart + 1];
    const z2 = data[zipStart + 2], z3 = data[zipStart + 3];
    if (!(z0 === 0x50 && z1 === 0x4b && (z2 === 0x03 || z2 === 0x05 || z2 === 0x07))) {
      return {
        kind: 'failed',
        message: `CRX header parsed but payload does not start with PK ZIP magic at offset ${zipStart}`,
      };
    }

    const zipBytes = data.subarray(zipStart);
    ctx.progress.report({ message: 'unpacking ZIP payload…', increment: 10 });
    return await extractZipToMemfs(ctx, zipBytes);
  }
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (
    (buf[off] ?? 0) |
    ((buf[off + 1] ?? 0) << 8) |
    ((buf[off + 2] ?? 0) << 16) |
    ((buf[off + 3] ?? 0) << 24)
  ) >>> 0;
}
```

### 4.2 `src/handlers/zip-based.ts` — supersedes the existing file

Verified API surface matches the file we already have. We add:

- `appx`, `appxbundle`, `msixbundle` to the format list (MSIX siblings — same
  OPC ZIP shape, per Microsoft Learn);
- an `originalSize` cap (skip individual entries >256 MB) so a malicious ZIP
  bomb can't OOM the extension host;
- recognition of `[Content_Types].xml` as the primary file when no other
  manifest is present (this is the OPC root per the VSIX anatomy doc).

```typescript
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';

/** Hard cap on a single entry's decompressed size. */
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;

/**
 * Plain-ZIP container handler.
 *
 * Verified container shapes (live sources, 2026-05-17):
 *   - XPI: "ZIP files with a different extension"
 *           — extensionworkshop.com/documentation/publish/package-your-extension/
 *   - VSIX: OPC ZIP with [Content_Types].xml + extension.vsixmanifest
 *           — learn.microsoft.com/.../anatomy-of-a-vsix-package
 *   - MSIX/APPX(BUNDLE): OPC ZIP with AppxManifest.xml
 *           — learn.microsoft.com/windows/msix/desktop/desktop-to-uwp-manual-conversion
 *   - JAR / AAB / APK: plain ZIP per the JAR/Android specs (handled by deeper
 *     handlers when available; we are the fallback).
 */
export class ZipBasedHandler implements Handler {
  readonly id = 'zip-extract';
  readonly displayName = 'Extract ZIP container';
  readonly formats = [
    'zip',
    'xpi',
    'vsix',
    'msix',
    'appx',
    'appxbundle',
    'msixbundle',
    'java-jar',
    'android-apk',
    'android-aab',
  ];
  readonly priority = 10;

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    ctx.progress.report({ message: 'reading archive…', increment: 5 });
    const data = await fs.readFile(ctx.uri.fsPath);
    return await extractZipToMemfs(ctx, data);
  }
}

/** Extract a ZIP archive (as Uint8Array) into the memfs anchor. */
export async function extractZipToMemfs(
  ctx: HandlerContext,
  zipBytes: Uint8Array,
): Promise<HandlerResult> {
  const logger = getLogger();
  ctx.output.createDirectory(ctx.anchor);
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zipBytes, {
      filter: (f) => f.originalSize <= MAX_ENTRY_BYTES,
    });
  } catch (err) {
    return {
      kind: 'failed',
      message: `not a valid ZIP archive: ${(err as Error).message}`,
    };
  }
  const names = Object.keys(entries);
  logger.info(`zip-extract: ${names.length} entries`);

  let manifestUri: vscode.Uri | undefined;
  let manifestLang: string | undefined;
  let contentTypesUri: vscode.Uri | undefined;

  const total = Math.max(1, names.length);
  let i = 0;
  for (const [name, bytes] of Object.entries(entries)) {
    if (ctx.token.isCancellationRequested) {
      return { kind: 'failed', message: 'cancelled' };
    }
    if (name.endsWith('/')) {
      const dirUri = childUri(ctx.anchor, name);
      ctx.output.createDirectory(dirUri);
    } else {
      const fileUri = childUri(ctx.anchor, name);
      ensureParent(ctx, fileUri);
      ctx.output.writeFile(fileUri, bytes, { create: true, overwrite: true });
      const base = path.posix.basename(name).toLowerCase();
      if (!manifestUri) {
        if (
          base === 'manifest.json' ||
          base === 'manifest.webmanifest' ||
          base === 'extension.vsixmanifest' ||
          base === 'androidmanifest.xml' ||
          base === 'appxmanifest.xml' ||
          base === 'install.rdf'
        ) {
          manifestUri = fileUri;
          manifestLang = base.endsWith('.json') || base.endsWith('.webmanifest') ? 'json' : 'xml';
        } else if (base === '[content_types].xml') {
          // OPC root — remember it so we can fall back to it.
          contentTypesUri = fileUri;
        }
      }
    }
    i++;
    if (i % 50 === 0) {
      ctx.progress.report({
        message: `unpacking ${i}/${total}`,
        increment: (50 / total) * 100,
      });
    }
  }
  ctx.progress.report({ message: `unpacked ${i} entries`, increment: 100 });

  if (manifestUri && manifestLang) {
    return { kind: 'tree', primaryUri: manifestUri, language: manifestLang };
  }
  if (contentTypesUri) {
    return { kind: 'tree', primaryUri: contentTypesUri, language: 'xml' };
  }
  return { kind: 'tree' };
}

function childUri(anchor: vscode.Uri, relPath: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: anchor.scheme,
    path: path.posix.join(anchor.path, relPath.replace(/\\/g, '/')),
  });
}

function ensureParent(ctx: HandlerContext, fileUri: vscode.Uri): void {
  const parts = fileUri.path.split('/').filter(Boolean);
  parts.pop();
  let curr = vscode.Uri.from({ scheme: fileUri.scheme, path: '/' });
  for (const p of parts) {
    curr = vscode.Uri.from({ scheme: curr.scheme, path: path.posix.join(curr.path, p) });
    try {
      ctx.output.createDirectory(curr);
    } catch {
      // already exists
    }
  }
}

/** Helper exported for tests / programmatic use. */
export function _decodeText(bytes: Uint8Array): string {
  return strFromU8(bytes);
}
```

### 4.3 `src/handlers/electron-asar.ts` — supersedes the existing file

The existing file is correct for `@electron/asar` v4.2.0. We add:

- a `listPackage`-based pre-scan (logged) so the user sees a count before the
  extract begins;
- a friendly error if the file isn't actually an asar (asar throws a vague
  `Error` otherwise).

```typescript
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';

/**
 * Electron `.asar` archive extractor.
 *
 * Verified API surface (@electron/asar v4.2.0, fetched via Context7 2026-05-17):
 *   extractAll(archivePath, dest):       void         (SYNC)
 *   listPackage(archivePath, opts):      string[]     (SYNC)
 *   extractFile(archivePath, file, ...): Buffer       (SYNC)
 *   createPackage(src, dest):            Promise<void>
 */
export class ElectronAsarHandler implements Handler {
  readonly id = 'electron-asar';
  readonly displayName = 'Extract Electron .asar';
  readonly formats = ['asar'];
  readonly priority = 100;

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    ctx.output.createDirectory(ctx.anchor);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-asar-'));
    try {
      ctx.progress.report({ message: 'reading asar header…', increment: 2 });
      const asar = await import('@electron/asar');

      // Pre-scan: surface a count, and fail fast on non-asar input.
      let entries: string[];
      try {
        entries = asar.listPackage(ctx.uri.fsPath, { isPack: false });
      } catch (err) {
        return {
          kind: 'failed',
          message: `not a valid Electron asar archive: ${(err as Error).message}`,
        };
      }
      logger.info(`electron-asar: ${entries.length} entries`);
      ctx.progress.report({
        message: `extracting ${entries.length} entries…`,
        increment: 5,
      });

      // extractAll is synchronous in @electron/asar 4.x.
      asar.extractAll(ctx.uri.fsPath, tmpDir);
      ctx.progress.report({ message: 'ingesting into virtual fs…', increment: 50 });
      await ctx.output.ingestDirectory(ctx.anchor, tmpDir);
      ctx.progress.report({ message: 'done', increment: 100 });
      return { kind: 'tree' };
    } catch (err) {
      logger.error(`electron-asar failed: ${(err as Error).message}`);
      return { kind: 'failed', message: (err as Error).message };
    } finally {
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
```

### 4.4 `src/handlers/wasm-decompile.ts` — new

```typescript
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { ToolchainManager } from '../toolchain/manager.js';
import { getLogger } from '../util/logger.js';

/**
 * Decompile a `.wasm` to wabt's C-like pseudo-syntax via `wasm-decompile`.
 *
 * Verified against `webassembly.github.io/wabt/doc/wasm-decompile.1.html`:
 *   wasm-decompile [options] file [-o FILENAME]
 *   --enable-all  enable every supported proposal (we always pass this)
 *
 * For core-wasm modules this is the most readable output we can produce. For
 * Component-Model wasm, prefer `wasm-tools` (see wasm-tools.ts).
 */
export class WasmDecompileHandler implements Handler {
  readonly id = 'wasm-decompile';
  readonly displayName = 'Decompile WebAssembly (wabt wasm-decompile)';
  readonly formats = ['wasm'];
  readonly priority = 80;

  async available(): Promise<boolean> {
    return true; // toolchain manager will fetch on first use
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    ctx.progress.report({ message: 'resolving wabt…', increment: 5 });
    const tc = new ToolchainManager(ctx.storage.globalStorage);
    const exe = await tc.resolve('wabt', 'wasm-decompile');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-wasm-'));
    const outFile = path.join(tmpDir, path.basename(ctx.uri.fsPath) + '.dcmp');
    try {
      ctx.progress.report({ message: 'running wasm-decompile…', increment: 20 });
      await spawnAndCapture(exe, [ctx.uri.fsPath, '--enable-all', '-o', outFile], ctx);
      const text = await fs.readFile(outFile);
      const outUri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, path.basename(outFile)),
      });
      ctx.output.createDirectory(ctx.anchor);
      ctx.output.writeFile(outUri, text, { create: true, overwrite: true });
      ctx.progress.report({ message: 'done', increment: 100 });
      logger.info(`wasm-decompile: wrote ${text.length} bytes`);
      return { kind: 'single', primaryUri: outUri, language: 'c' };
    } catch (err) {
      logger.error(`wasm-decompile failed: ${(err as Error).message}`);
      return { kind: 'failed', message: (err as Error).message };
    } finally {
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

function spawnAndCapture(
  cmd: string,
  args: readonly string[],
  ctx: HandlerContext,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (b) => stderr.push(b));
    ctx.token.onCancellationRequested(() => child.kill('SIGTERM'));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `wasm-decompile exited ${code}: ${Buffer.concat(stderr).toString('utf8')}`,
          ),
        );
    });
  });
}
```

### 4.5 `src/handlers/wasm-tools.ts` — new (Component Model)

```typescript
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { ToolchainManager } from '../toolchain/manager.js';
import { getLogger } from '../util/logger.js';

/**
 * Component-Model aware printer using bytecodealliance/wasm-tools.
 *
 * Verified against `github.com/bytecodealliance/wasm-tools/blob/main/README.md`
 * (fetched 2026-05-17):
 *   wasm-tools print     <in.wasm> -o out.wat   # binary → text
 *   wasm-tools component wit <in.wasm> -o out.wit  # extract WIT IDL
 *
 * Priority is higher than wasm-decompile for component-model `.wasm` (handler
 * dispatcher uses `format.details.componentModel === true` to discriminate; the
 * detector sets that flag when it sees the component-model preamble bytes
 * 0x00 0x61 0x73 0x6d 0x0d 0x00 0x01 0x00).
 */
export class WasmToolsHandler implements Handler {
  readonly id = 'wasm-tools';
  readonly displayName = 'Print WebAssembly Component (wasm-tools)';
  readonly formats = ['wasm'];
  readonly priority = 90; // beats wasm-decompile when component-model is detected

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const isComponent = (ctx.format.details?.componentModel as boolean | undefined) ?? false;

    const tc = new ToolchainManager(ctx.storage.globalStorage);
    ctx.progress.report({ message: 'resolving wasm-tools…', increment: 5 });
    const exe = await tc.resolve('wasm-tools', 'wasm-tools');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-wt-'));
    try {
      ctx.output.createDirectory(ctx.anchor);

      // Always emit the WAT print.
      const watOut = path.join(tmpDir, path.basename(ctx.uri.fsPath) + '.wat');
      ctx.progress.report({ message: 'wasm-tools print…', increment: 20 });
      await runOne(exe, ['print', ctx.uri.fsPath, '-o', watOut], ctx);
      const watBytes = await fs.readFile(watOut);
      const watUri = childUri(ctx.anchor, path.basename(watOut));
      ctx.output.writeFile(watUri, watBytes, { create: true, overwrite: true });

      // For components, also extract the WIT interface.
      let primary: vscode.Uri = watUri;
      let primaryLang = 'wat';
      if (isComponent) {
        const witOut = path.join(tmpDir, path.basename(ctx.uri.fsPath) + '.wit');
        ctx.progress.report({ message: 'wasm-tools component wit…', increment: 50 });
        try {
          await runOne(exe, ['component', 'wit', ctx.uri.fsPath, '-o', witOut], ctx);
          const witBytes = await fs.readFile(witOut);
          const witUri = childUri(ctx.anchor, path.basename(witOut));
          ctx.output.writeFile(witUri, witBytes, { create: true, overwrite: true });
          primary = witUri;
          primaryLang = 'wit';
        } catch (e) {
          // print already succeeded; degrade gracefully.
          logger.warn(`component wit failed, falling back to WAT: ${(e as Error).message}`);
        }
      }
      ctx.progress.report({ message: 'done', increment: 100 });
      return { kind: 'tree', primaryUri: primary, language: primaryLang };
    } catch (err) {
      logger.error(`wasm-tools failed: ${(err as Error).message}`);
      return { kind: 'failed', message: (err as Error).message };
    } finally {
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

function childUri(anchor: vscode.Uri, name: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: anchor.scheme,
    path: path.posix.join(anchor.path, name),
  });
}

function runOne(
  cmd: string,
  args: readonly string[],
  ctx: HandlerContext,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (b) => stderr.push(b));
    ctx.token.onCancellationRequested(() => child.kill('SIGTERM'));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `wasm-tools exited ${code}: ${Buffer.concat(stderr).toString('utf8')}`,
          ),
        );
    });
  });
}
```

### 4.6 `src/handlers/wasm-objdump.ts` — optional secondary view

```typescript
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { ToolchainManager } from '../toolchain/manager.js';

/**
 * wabt `wasm-objdump` — verified flags via webassembly.github.io/wabt/doc/wasm-objdump.1.html:
 *   -h  --headers          print section headers
 *   -d  --disassemble      disassemble function bodies
 *   -x  --details          show section details
 *   -s  --full-contents    raw section bytes
 *
 * Run with -h -x -d -s, combine into a single output file. Registered as a
 * lower-priority alternative behind wasm-decompile / wasm-tools.
 */
export class WasmObjdumpHandler implements Handler {
  readonly id = 'wasm-objdump';
  readonly displayName = 'objdump WebAssembly (wabt wasm-objdump)';
  readonly formats = ['wasm'];
  readonly priority = 30;

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const tc = new ToolchainManager(ctx.storage.globalStorage);
    const exe = await tc.resolve('wabt', 'wasm-objdump');
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-objdump-'));
    try {
      const out = await runCapture(exe, ['-h', '-x', '-d', '-s', ctx.uri.fsPath]);
      ctx.output.createDirectory(ctx.anchor);
      const outUri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, path.basename(ctx.uri.fsPath) + '.objdump.txt'),
      });
      ctx.output.writeFile(outUri, Buffer.from(out, 'utf8'), { create: true, overwrite: true });
      return { kind: 'single', primaryUri: outUri, language: 'plaintext' };
    } finally {
      try { await fs.rm(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

function runCapture(cmd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (b) => stdout.push(b));
    child.stderr.on('data', (b) => stderr.push(b));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve(Buffer.concat(stdout).toString('utf8'))
        : reject(new Error(`wasm-objdump exited ${code}: ${Buffer.concat(stderr).toString('utf8')}`)),
    );
  });
}
```

---

## 5. Registry hookup

`src/handlers/index.ts` gains three new lines in Phase B:

```typescript
import { WasmDecompileHandler } from './wasm-decompile.js';
import { WasmToolsHandler } from './wasm-tools.js';
import { WasmObjdumpHandler } from './wasm-objdump.js';
// …
registry.register(new WasmToolsHandler());     // priority 90 — wins on component-model
registry.register(new WasmDecompileHandler()); // priority 80 — primary for core wasm
registry.register(new WasmObjdumpHandler());   // priority 30 — fallback view
```

The dispatcher already chooses by `format.id` + `priority`. The
component-model discrimination lives in the detector (look for the 8-byte
preamble `00 61 73 6d 0d 00 01 00`) which sets
`details.componentModel = true`; `WasmToolsHandler` uses that to enable the
WIT extraction branch.

---

## 6. Manifest fragment

See `docs/plans/manifest-fragments/tier3.json`. It contains
`ToolManifestEntry` records for `wabt`, `wasm-tools`, and `binaryen` with
verified URL + sha256 for **win32-x64**, **darwin-x64**, **darwin-arm64**,
**linux-x64**, and **linux-arm64**. All sha256 values come from the GitHub
release-asset `digest` field (which equals the published `.sha256` sidecar).
The toolchain manager already refuses to install entries whose sha256 is
empty, so these are production-ready.

---

## 7. Pre-flight checklist

| Item | Status | Notes |
|------|--------|-------|
| CRX3 layout matches HEAD spec | ✅ | Verified against `crx3.proto` and `crx_file.h` on chromium HEAD. |
| CRX2 layout matches archived spec | ✅ | Vanderbilt mirror + chromium 62.x docs template. Chromium HEAD no longer carries `crx2_file.h`. |
| CrOD diff format detected and rejected gracefully | ✅ | New code path in `crx-extract.ts`. |
| XPI = plain ZIP | ✅ | extensionworkshop.com confirms. |
| VSIX = OPC ZIP, primary `extension.vsixmanifest` | ✅ | learn.microsoft.com/anatomy-of-a-vsix-package confirms. |
| MSIX / APPX = OPC ZIP, primary `AppxManifest.xml` | ✅ | learn.microsoft.com/desktop-to-uwp-manual-conversion confirms. |
| `@electron/asar` v4.2.0 `extractAll` is sync | ✅ | Context7 /electron/asar llms.txt confirms; existing handler signature already matches. |
| `fflate` `unzipSync` signature unchanged in 0.8.x | ✅ | Context7 /101arrowz/fflate confirms; types stable. |
| wabt 1.0.41 Windows asset URL + sha256 pinned | ✅ | `gh release view --repo WebAssembly/wabt`. |
| wasm-tools v1.249.0 Windows asset URL + sha256 pinned | ✅ | `gh release view --repo bytecodealliance/wasm-tools`. |
| binaryen version_129 Windows asset URL + sha256 pinned | ✅ | `gh release view --repo WebAssembly/binaryen`. |
| binaryen Windows tarball is 80 MB | ⚠ | Large download — gate behind explicit "Try alternative wasm view" command rather than auto-installing on first use. |
| Twiggy not used | ✅ | Repo is archived (`archived: true` via GitHub API). |
| Tauri / NW.js handled in Tier 1 | ⚠ | Documented above as out-of-scope for this tier; cross-link from Tier 1 plan. |
| ZIP-bomb mitigation | ✅ | `unzipSync` filter rejects any entry whose `originalSize > 256 MB`. |
| `wasm-tools component embed` flag details | ❌ | `[VERIFY: not used in decompile path; revisit if/when we add round-trip authoring]`. |

---

## 8. Sources (live, 2026-05-17)

- chromium CRX3 spec: `chromium.googlesource.com/chromium/src/+/HEAD/components/crx_file/crx3.proto`
- chromium CRX magic constants: `chromium.googlesource.com/chromium/src/+/HEAD/components/crx_file/crx_file.h`
- chromium CRX directory & README: `chromium.googlesource.com/chromium/src/+/refs/heads/main/components/crx_file/`
- CRX2 legacy layout (mirror): `www.dre.vanderbilt.edu/~schmidt/android/android-4.0/external/chromium/chrome/common/extensions/docs/crx.html`
- XPI = ZIP: `extensionworkshop.com/documentation/publish/package-your-extension/`
- VSIX = OPC ZIP: `learn.microsoft.com/en-us/visualstudio/extensibility/anatomy-of-a-vsix-package`
- MSIX = OPC ZIP + AppxManifest: `learn.microsoft.com/windows/msix/desktop/desktop-to-uwp-manual-conversion`
- wabt 1.0.41 release JSON: `gh release view --repo WebAssembly/wabt`
- wabt CLI man pages: `webassembly.github.io/wabt/doc/wasm-decompile.1.html`, `wasm-objdump.1.html`
- wasm-tools v1.249.0 release JSON: `gh release view --repo bytecodealliance/wasm-tools`
- wasm-tools README: `github.com/bytecodealliance/wasm-tools/blob/main/README.md`
- binaryen version_129 release JSON: `gh release view --repo WebAssembly/binaryen`
- binaryen README: `github.com/WebAssembly/binaryen/blob/main/README.md`
- @electron/asar v4.2.0 npm: `npm view @electron/asar version`; Context7 `/electron/asar`
- fflate v0.8.3 npm: `npm view fflate version`; Context7 `/101arrowz/fflate`
- Twiggy archival status: `api.github.com/repos/AlexEne/twiggy` → `"archived": true`
