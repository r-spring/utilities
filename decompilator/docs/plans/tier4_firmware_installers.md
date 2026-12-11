# Tier-4 — Firmware, Installers, Containers, Obscure Archives

Status: planning · scope: Tier-4 dispatcher coverage · cite-every-fact

This tier handles the long tail: Windows installer payloads (MSI, NSIS, Inno
Setup, MSIX), disc images (ISO, IMG, VHD/VHDX/VMDK), UEFI firmware images,
Linux package containers (RPM, DEB, CPIO, WIM), Docker `.tar` images, and
exotic archive formats (RAR, SquashFS, CRAMFS, JFFS2, UBIFS, …).

The dominant principle: **one tool covers most of it**. 7-Zip alone unpacks
~80% of the formats in this tier; specialist tools are reserved for cases
where 7-Zip's read-only or partial support is insufficient (Inno Setup
script extraction, MSI custom-action recovery, UEFI section parsing,
SquashFS rebuilds).

All version, URL, and sha256 facts in this document were verified on
2026-05-17 via the corresponding upstream sources and recomputed locally
where the upstream did not publish a hash. Anything I could not verify
is tagged `[VERIFY: …]`.

---

## 1 · Decision summary

The dispatcher routes `FormatId → primary handler → fallback chain`.
Confidence comes from the Tier-1 format-detector; this tier only
declares which handlers register against which ids.

| FormatId           | Primary handler         | Fallback 1            | Fallback 2     | Notes |
|--------------------|-------------------------|-----------------------|-----------------|-------|
| `7z`               | `sevenzip`              | —                     | —               | Native format. |
| `rar`              | `sevenzip` (RAR3/5 ro)  | —                     | —               | Read-only; unRAR clause in LICENSE. |
| `iso`              | `sevenzip`              | `qemu-img info`       | —               | ISO9660 + UDF + El-Torito. |
| `cab`              | `sevenzip`              | `cabextract` (POSIX)  | `expand.exe` (Win-only) | Native LZX. |
| `msi`              | `lessmsi`               | `sevenzip`            | —               | lessmsi gives Tables/Streams trees. |
| `nsis-installer`   | `sevenzip`              | —                     | —               | 7-Zip parses NSIS script + payload. |
| `inno-installer`   | `innoextract`           | `sevenzip` (limited)  | —               | innoextract decodes `[Setup]` script. |
| `msix` / `appx`    | (Tier-3 ZIP handler)    | `sevenzip`            | —               | ZIP-based per MS docs. |
| `rpm`              | `sevenzip`              | `rpm2cpio + cpio`     | —               | 7-Zip handles RPM v3/v4. |
| `deb`              | `sevenzip`              | `ar + tar`            | —               | `data.tar.*` inside `ar` archive. |
| `cpio`             | `sevenzip`              | `cpio` (POSIX)        | —               |       |
| `wim` / `swm`      | `sevenzip`              | `wimlib` (`[VERIFY]`) | —               | Used by Windows install media. |
| `vhd` / `vhdx`     | `sevenzip` (ro)         | `qemu-img info`       | —               |       |
| `vmdk` / `vdi`     | `qemu-img info`         | `sevenzip` (ro)       | —               | qemu-img also converts. |
| `squashfs`         | `sevenzip` (ro)         | `unblob` (Docker)     | `unsquashfs`    | 7-Zip ro covers most. |
| `cramfs` / `jffs2` | `unblob` (Docker)       | `binwalk -e`          | —               | Niche. |
| `firmware-uefi`    | `uefi-extract`          | `binwalk -e`          | —               | UEFIExtract gives FFS tree. |
| `firmware-generic` | `binwalk -e`            | `unblob` (Docker)     | `sevenzip`      | Carved blobs + signatures. |
| `docker-image-tar` | `docker-image` (native) | `dive` (UX)           | `sevenzip`      | Pure Node tar/JSON parse. |

The 7-Zip format coverage list above is documented in the 7-Zip command
help (`7z i` lists registered codecs/formats) and on the upstream
homepage's "Features" section at <https://7-zip.org/>. The list reflects
the formats explicitly enumerated for the 26.01 release on the project
homepage and in the SourceForge / GitHub mirror project notes.

---

## 2 · Per-tool dossiers

### 2.1 · 7-Zip (`7z`, `7zz`, `7za`)

| Field             | Value |
|-------------------|-------|
| Homepage          | <https://7-zip.org/> |
| Source            | <https://github.com/ip7z/7zip> |
| Version verified  | **26.01** (2026-04-27) |
| License           | LGPL-2.1 + BSD-3 (parts) + BSD-2 (parts) + unRAR clause |
| Bundleable?       | Yes — LGPL permits binary redistribution with notice preservation |
| Windows asset     | `7z2601-x64.exe` (1,658,851 bytes) — **installer**, not a portable zip |
| Windows asset URL | <https://github.com/ip7z/7zip/releases/download/26.01/7z2601-x64.exe> |
| Win sha256        | `d64a0468f5b5b0b0fc5b2188450bcd655b70809d97b1c4535f2884635094377d` (computed 2026-05-17 from `curl -sL … \| sha256sum`) |
| Win "extra" asset | `7z2601-extra.7z` (1,759,805 bytes) — **portable**, contains `7za.exe` (standalone console, no DLL) |
| Extra URL         | <https://github.com/ip7z/7zip/releases/download/26.01/7z2601-extra.7z> |
| Extra sha256      | `05cda5442075a7c6ce246ca1bbb9b1f1d6f1787a9559156f9b8b2dad29a86971` (computed 2026-05-17) |
| Version arg       | `-v` is not supported; use `--help` first line: `7-Zip 26.01 (x64) …` |

**Bootstrap problem.** The "extra" package is itself a `.7z` archive. We
need 7-Zip to extract 7-Zip. We resolve this two ways:

1. Use the **`.exe` installer** in silent mode (`/S` switch) which writes
   `7z.exe` + `7z.dll` to a known directory. This is the production
   path on `win32-x64`.
2. On `linux-x64` and `darwin-*`, ship a self-contained tarball: 7-Zip
   maintainers publish `7z2601-linux-x64.tar.xz`, `7z2601-mac.tar.xz`,
   `7z2601-linux-arm64.tar.xz` on the same release page (verified via
   <https://github.com/ip7z/7zip/releases/tag/26.01>). These tarballs
   extract via the platform's native `tar` — no bootstrap loop.

**License compliance** (verified 2026-05-17 against
<https://7-zip.org/license.txt>): we must (a) preserve all license
notices when redistributing the binary, (b) display attribution and a
pointer to source in our extension's third-party notices, and (c)
NOT use the unRAR-derived code to create RAR archives (we only ever
extract — compliant). The extension's `THIRD_PARTY_NOTICES.md`
already has scaffolding for this style of notice from Tier-2.

**CLI surface used by the handler:**

```sh
7zz x ARCHIVE -oOUTDIR -y -bsp1 -bso1   # extract, overwrite, progress to stdout
7zz l ARCHIVE -slt                       # list, machine-parseable
7zz t ARCHIVE                            # integrity test (CRC)
```

`-bsp1` redirects progress (percent) to stdout stream 1. `-bso1` keeps
"normal" output on stdout 1. Together they make progress parsing
deterministic. (Verified by reading 7-Zip's `--help` output enumerating
`-bs{o|e|p}{0|1|2}` stream redirection switches; this has been stable
since v15.x.)

**Format coverage explicitly used by Tier-4 (from the 7-Zip homepage
features list):** 7z, ZIP, GZIP, BZIP2, TAR, XZ, WIM, AR, ARJ, CAB,
CHM, CPIO, CramFS, DMG (partial), EXT, FAT, GPT, HFS, IHEX, ISO, LZH,
LZMA, MBR, MSI, NSIS, NTFS, QCOW2, RAR (ro), RPM, SquashFS, UDF, UEFI,
VDI, VHD, VHDX, VMDK, WIM, XAR, Z. (Source: <https://7-zip.org/>
"Features" section; the same list appears in the GitHub repository
README at `ip7z/7zip`.)

### 2.2 · lessmsi

| Field             | Value |
|-------------------|-------|
| Repo              | <https://github.com/activescott/lessmsi> |
| Version verified  | **v2.12.9** (published 2026-04-02, via `gh release view`) |
| License           | Apache-2.0 |
| Bundleable?       | Yes — Apache-2.0 with notice file |
| Windows asset     | `lessmsi-v2.12.9.zip` (740,956 bytes) — .NET Framework app |
| Asset URL         | <https://github.com/activescott/lessmsi/releases/download/v2.12.9/lessmsi-v2.12.9.zip> |
| Win sha256        | `5b4e187e74b184ad3a63ccf06c3d17dae2b8c4b6c298a996dbd51a9f6db29d21` (asset digest reported by `gh release view --json assets`, cross-checked by local download) |
| Runtime           | Requires .NET Framework 4.x **or** .NET 6 (`[VERIFY: which is required]`) on Windows; Mono on Linux/macOS |
| Version arg       | `lessmsi v` (prints version + build) |

**CLI surface.**

```sh
lessmsi x APP.msi OUTDIR\          # extract Files + Streams + Tables
lessmsi l APP.msi                  # list files
lessmsi /t Property APP.msi        # dump a specific table (e.g. registry, custom actions)
```

The `x` mode produces:

```
OUTDIR/
├── SourceDir/        # the actual file tree the installer would lay down
└── (no Tables/ unless --tables is passed; we always pass `--tables` so the
   reverse engineer can inspect CustomAction, RegistryKey, ServiceInstall,
   InstallExecuteSequence, …)
```

**Platform caveat.** lessmsi is a Windows .NET application. On macOS and
Linux we fall back to `7zz x msi` which produces a similar file tree but
without the formatted Tables view. This is acceptable since MSI is a
Windows-native format and reverse-engineering is most often done on
Windows.

### 2.3 · innoextract

| Field             | Value |
|-------------------|-------|
| Homepage          | <https://constexpr.org/innoextract/> |
| Repo              | <https://github.com/dscharrer/innoextract> |
| Version verified  | **1.9** (published 2020-08-09, latest at the GitHub release listing and the upstream homepage as of 2026-05-17) |
| License           | zlib |
| Bundleable?       | Yes — zlib license is permissive and notice-only |
| Windows asset     | `innoextract-1.9-windows.zip` (520,705 bytes) |
| Asset URL         | <https://github.com/dscharrer/innoextract/releases/download/1.9/innoextract-1.9-windows.zip> |
| Win sha256        | `6989342c9b026a00a72a38f23b62a8e6a22cc5de69805cf47d68ac2fec993065` (computed 2026-05-17) |
| Upstream MD5      | `72d0d0dd874b6236eaa44411f4470ee1` (published on constexpr.org; we use the sha256 above for verification) |
| Version arg       | `--version` (prints `innoextract 1.9`) |
| Inno Setup support| up to **Inno Setup 6.1.0** (per release notes); newer Inno installers may emit `unsupported version` |

**CLI surface.**

```sh
innoextract --list INSTALLER.exe                  # list payload
innoextract --extract --output-dir=OUT/ INSTALLER.exe
innoextract --silent --extract --include "app/" INSTALLER.exe   # subset
innoextract --dump --output-dir=OUT/ INSTALLER.exe              # raw streams
```

Innoextract recovers the `[Setup]` script as part of `--extract` (written
to `app/`). This is the chief value-add over 7-Zip's NSIS-style
treatment of Inno installers, where the script is lost.

**Staleness risk.** Innoextract 1.9 is from 2020. Inno Setup 6.4 was
released [VERIFY: latest Inno Setup version] and is the dominant
packager today. We emit a graceful warning in the handler when
`innoextract` returns "unsupported version" and fall back to a `7zz`
attempt (which will at least carve filenames + raw streams).

### 2.4 · UEFITool / UEFIExtract / UEFIFind

| Field             | Value |
|-------------------|-------|
| Repo              | <https://github.com/LongSoft/UEFITool> |
| Version verified  | **A74** (New-Engine, published 2026-04-16, via `gh release view`) |
| License           | BSD-2-Clause |
| Bundleable?       | Yes — BSD-2 is permissive |
| Tools             | `UEFIExtract` (CLI), `UEFIFind` (CLI search), `UEFITool` (GUI; we do not use) |
| Windows asset     | `UEFIExtract_NE_A74_win64.zip` (497,260 bytes) |
| Asset URL         | <https://github.com/LongSoft/UEFITool/releases/download/A74/UEFIExtract_NE_A74_win64.zip> |
| Win sha256        | `9a3edcf0daa14787c0eeade7859738e3d7f35aa6b27070e564577758ecd5faa2` (asset digest from gh; locally verified) |
| Linux asset       | `UEFIExtract_NE_A74_x64_linux.zip` |
| Linux sha256      | `56bf6d8970033673ee4ba337594eb745c3926e5943f7c53ca912b5fd602e8f21` (asset digest from gh) |
| macOS universal   | `UEFIExtract_NE_A74_universal_mac.zip` |
| macOS sha256      | `7c66b9af4c6692d38f16ced7253340ec4926b168b2506c2a038e75386dcb4314` (asset digest from gh) |
| Version arg       | `UEFIExtract --version` (prints `UEFIExtract NE A74`) |

**CLI surface.**

```sh
UEFIExtract image.bin all                # extract every FFS file
UEFIExtract image.bin unpack             # only top-level firmware volumes
UEFIExtract image.bin dump               # produce a tree of body + header sections
```

The output is a directory `image.bin.dump/` with FFS volumes and
sections named by GUID. We render the tree as-is into the memfs.

### 2.5 · binwalk v3

| Field             | Value |
|-------------------|-------|
| Repo              | <https://github.com/ReFirmLabs/binwalk> |
| Version verified  | **v3.1.0** (published 2024-10-31, latest as of 2026-05-17) |
| License           | MIT |
| Asset published?  | **No release assets** — `gh release view` returns `"assets":[]` for v3.1.0 |
| Build path        | Rust toolchain → `cargo install binwalk` or source build |
| Bundleable?       | Not as a prebuilt binary — we resolve via `which binwalk` only; we do **not** auto-download |
| Version arg       | `binwalk --version` |

**CLI surface (v3 = Rust rewrite, slightly different from v2 Python flags).**

```sh
binwalk firmware.bin              # signature scan
binwalk -e firmware.bin           # extract carved payloads to ./extracted.*/
binwalk -M -e firmware.bin        # recursive
binwalk --json firmware.bin       # machine-readable scan
```

Because v3.1.0 ships no prebuilt assets, we list binwalk as an
**optional** tool: if the user has `binwalk` on `$PATH`, we use it; if
not, we surface a one-click toast suggesting `cargo install binwalk`.
The dispatcher must not auto-download a Rust toolchain.

### 2.6 · unblob

| Field             | Value |
|-------------------|-------|
| Repo              | <https://github.com/onekey-sec/unblob> |
| Version verified  | **26.3.30** (published 2026-03-30, via `gh release view`) |
| License           | MIT |
| Packaging         | Python wheels for `linux_x86_64`, `linux_aarch64`, `macos_x86_64`, `macos_arm64`. **No Windows wheel.** |
| Bundleable?       | No — depends on a constellation of native extractors (sasquatch, jefferson, ubi_reader, lzo, lz4, zstd, p7zip, …) that are awkward to ship pre-built |
| Recommended path  | **Docker**: `docker run --rm -v "$PWD":/data ghcr.io/onekey-sec/unblob:latest /data/firmware.bin` ([VERIFY: image tag stability — onekey-sec publishes :latest and version-pinned tags]) |
| Version arg       | `unblob --version` |

**On Windows we do not bundle unblob.** The handler detects whether
`docker` is on `$PATH` and offers a "run unblob in Docker?" prompt to
the user. If declined, falls back to `binwalk -e` and then `sevenzip`.

### 2.7 · dive

| Field             | Value |
|-------------------|-------|
| Repo              | <https://github.com/wagoodman/dive> |
| Version verified  | **v0.13.1** (published 2025-03-29, via `gh release view`) |
| License           | MIT |
| Windows asset     | `dive_0.13.1_windows_amd64.zip` (4,130,206 bytes) |
| Asset URL         | <https://github.com/wagoodman/dive/releases/download/v0.13.1/dive_0.13.1_windows_amd64.zip> |
| Win sha256        | `3e764ff28c7b89f4da679deac80483249fbbae3a1d512c103d54609eec09086a` (from `dive_0.13.1_checksums.txt` published as a release asset; downloaded and parsed 2026-05-17) |
| Linux amd64 sha256| `0970549eb4a306f8825a84145a2534153badb4d7dcf3febd1967c706367c3d0e` (same source) |
| macOS amd64 sha256| `04e4c1bac21be3aef99799cf0e470149a072ea4786be50718aa846cd13746523` |
| macOS arm64 sha256| `38b7fa95a13e7f4d0b3060c875fe7427c2a0613ecff674bb45156eb34bca0b09` |
| Linux arm64 sha256| `2fcd2cf20f634ccdb41efac44048b204bfc867c115641f37a7420693ed480a18` |

dive is primarily a TUI inspection tool. We do not bundle it into the
core extension flow; instead we expose a "Open in dive" command for
users who have it installed (because the TUI is interactive and ill-
suited to a headless VS Code background task).

### 2.8 · skopeo

| Field             | Value |
|-------------------|-------|
| Repo              | <https://github.com/containers/skopeo> |
| Version verified  | [VERIFY: latest release] |
| Platforms         | Linux + macOS + Windows (via WSL) |
| Bundleable?       | No — must be installed via OS package manager (`apt`, `dnf`, `brew`, `pacman`); no upstream Windows binary |
| Use case          | Pull / inspect remote OCI / Docker registry images without a docker daemon |

We resolve skopeo via `which skopeo` only. Windows users get a "skopeo
not available — install via WSL or Linux package manager" hint.

### 2.9 · qemu-img

| Field             | Value |
|-------------------|-------|
| Homepage          | <https://qemu.weilnetz.de/w64/> (community Windows builds) |
| Version verified  | **qemu-w64-setup-20260501.exe** (build dated 2026-05-01; QEMU upstream 11.0.0 [VERIFY: exact version embedded]) |
| License           | GPL-2.0 |
| Bundleable?       | Problematic — full QEMU installer is ~190 MB; the binary is also signed with an expired certificate per qemu.weilnetz.de's own disclaimer ("experimental software"); the GPL-2.0 license requires source distribution |
| Asset             | `qemu-w64-setup-20260501.exe` (~190 MB) |
| Asset URL         | <https://qemu.weilnetz.de/w64/qemu-w64-setup-20260501.exe> |
| SHA-512 (upstream)| `3d6b996bb904666f3b7ff62bed233b2d21dffe96f512af0a7151cfcc828bc5c8f9b62623cf2a9d363a3ae48111761f4630cce776eacb9b70d83e61e6ae50de47` (from qemu.weilnetz.de/w64/qemu-w64-setup-20260501.sha512) |
| Win sha256        | [VERIFY: download is 190 MB; we do not bundle, only document] |

**Decision: do not auto-download qemu-img.** Instead, resolve via
`which qemu-img` on `$PATH` (and a settings hint
`decompilator.qemuImg.path`). If found, use:

```sh
qemu-img info disk.vmdk         # report format, virtual size, backing file
qemu-img convert -O raw disk.vhd disk.raw   # only on user opt-in
```

For inspecting VHD / VHDX / VMDK / VDI metadata, we use `qemu-img info`
when available; for content extraction we prefer 7-Zip's read-only
support, which is fast and does not require materializing the raw
image.

### 2.10 · cabextract

| Field             | Value |
|-------------------|-------|
| Homepage          | <https://www.cabextract.org.uk/> |
| Version verified  | **1.11** (released 2023-02-24, per upstream homepage) |
| License           | GPL-2.0 (binary); built on LGPL libmspack |
| Bundleable?       | **No prebuilt Windows binary distributed by upstream.** Only source tarball + Cygwin / Linux / BSD / macOS packages |
| Source            | `https://www.cabextract.org.uk/cabextract-1.11.tar.gz` (489,656 bytes; sha256 `b5546db1155e4c718ff3d4b278573604f30dd64c3c5bfd4657cd089b823a3ac6`, computed 2026-05-17) |
| Win path          | Use Windows's built-in `expand.exe` instead — see §2.11 |

We document cabextract for **POSIX fallback only**. On Windows we
prefer `7zz x` followed by `expand.exe` if 7-Zip fails on a malformed
CAB.

### 2.11 · Windows native `expand.exe`

Built-in on every supported Windows version (since XP). Per Microsoft
Learn (`microsoft_docs_search` results for `expand.exe Win32 command`),
the documented syntax is:

```sh
expand -F:* archive.cab destdir\
expand -R archive.cab destdir\           # rename
expand -D archive.cab                    # display contents
```

`expand.exe` is the last-resort CAB fallback on Windows; we never
bundle it (it's part of the OS).

---

## 3 · Handler skeletons

All handlers live in `src/handlers/` and conform to the `Handler`
interface defined in `src/dispatcher/types.ts`. They use `run()` from
`src/util/process.ts` for cancellable child-process execution and rely
on the `ToolchainManager` for resolution.

### 3.1 · `src/handlers/sevenzip.ts`

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { getLogger } from '../util/logger.js';
import { ToolchainManager } from '../toolchain/manager.js';

/**
 * 7-Zip handler — the workhorse of Tier-4.
 *
 * Covers the explicitly enumerated 7-Zip format list (verified against
 * https://7-zip.org/ as of 26.01): 7z, RAR, ISO, CAB, RPM, DEB, CPIO,
 * WIM, VHD, VHDX, NSIS, SquashFS (ro), and many more.
 *
 * Strategy:
 *   1. Resolve the `7zz` (or `7z.exe` on Windows) binary via ToolchainManager.
 *   2. Run `7zz l ARCHIVE -slt` to list entries (machine-readable).
 *   3. Run `7zz x ARCHIVE -oTEMP -y -bsp1 -bso1` extracting to a temp dir.
 *   4. Walk the temp dir and stream every file into the memfs.
 *   5. Clean up temp dir.
 *
 * We never invoke a shell, never use `shell: true`, and rely on `run()`
 * for SIGKILL-on-cancel semantics.
 */
export class SevenZipHandler implements Handler {
  readonly id = 'sevenzip';
  readonly displayName = '7-Zip extract';
  readonly formats = [
    '7z',
    'rar',
    'iso',
    'cab',
    'rpm',
    'deb',
    'cpio',
    'wim',
    'swm',
    'vhd',
    'vhdx',
    'nsis-installer',
    'disc-image',
    'tar',
    'squashfs',
    'cramfs',
    'xar',
    'arj',
    'lzh',
    'chm',
  ];
  readonly priority = 50;

  constructor(private readonly toolchain: ToolchainManager) {}

  async available(): Promise<boolean> {
    const exe = await this.toolchain.resolve('sevenzip', {
      settingsKey: 'sevenzip.path',
    });
    return exe !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await this.toolchain.resolve('sevenzip', {
      settingsKey: 'sevenzip.path',
    });
    if (!exe) {
      return { kind: 'failed', message: '7-Zip binary not resolvable' };
    }

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-7z-'));
    try {
      ctx.progress.report({ message: 'listing archive…', increment: 2 });

      // 1) list (machine-readable, -slt = "show technical")
      const listing = await run(exe, {
        args: ['l', ctx.uri.fsPath, '-slt', '-y'],
        token: ctx.token,
        timeoutMs: 60_000,
      });
      if (listing.code !== 0 && !ctx.token.isCancellationRequested) {
        logger.warn(`7zz l failed code=${listing.code}: ${listing.stderr.slice(0, 500)}`);
        return {
          kind: 'failed',
          message: `7-Zip could not list archive: ${shortError(listing.stderr)}`,
          diagnostics: { stage: 'list', code: listing.code, stderr: listing.stderr },
        };
      }
      const entryCount = countEntries(listing.stdout);
      logger.info(`7zz reports ${entryCount} entries in ${ctx.uri.fsPath}`);

      // 2) extract to temp dir
      ctx.progress.report({ message: `extracting ${entryCount} entries…`, increment: 5 });
      let lastPercent = 0;
      const extract = await run(exe, {
        args: ['x', ctx.uri.fsPath, `-o${tmpRoot}`, '-y', '-bsp1', '-bso1'],
        token: ctx.token,
        timeoutMs: 30 * 60_000,
        onStdout: (chunk) => {
          // Lines look like:  "  42% 17 - path/to/file"  — parse the leading %
          const m = chunk.match(/(\d{1,3})%/);
          if (m) {
            const pct = Math.min(99, parseInt(m[1]!, 10));
            if (pct > lastPercent) {
              ctx.progress.report({
                message: `extracting… ${pct}%`,
                increment: pct - lastPercent,
              });
              lastPercent = pct;
            }
          }
        },
      });
      if (extract.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (extract.code !== 0) {
        return {
          kind: 'failed',
          message: `7-Zip extraction failed: ${shortError(extract.stderr)}`,
          diagnostics: { stage: 'extract', code: extract.code, stderr: extract.stderr },
        };
      }

      // 3) ingest temp dir into memfs anchor
      ctx.output.createDirectory(ctx.anchor);
      let ingested = 0;
      const total = entryCount || 1;
      await walkAndIngest(tmpRoot, ctx, (rel) => {
        ingested++;
        if (ingested % 25 === 0) {
          ctx.progress.report({
            message: `ingesting ${ingested}/${total}: ${rel}`,
            // map remaining 90→99 range to ingest progress
            increment: Math.max(0, Math.min(0.4, (1 / total) * 25)),
          });
        }
      });

      ctx.progress.report({ message: `unpacked ${ingested} files`, increment: 100 });
      return { kind: 'tree' };
    } finally {
      // Best-effort cleanup; do not throw if the user cancelled mid-write
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Walk a directory recursively, streaming every file into the memfs anchor.
 * Preserves relative paths. Skips symlinks (7-Zip rarely emits them and we
 * do not want to follow them out of the temp dir).
 */
async function walkAndIngest(
  root: string,
  ctx: HandlerContext,
  onFile: (rel: string) => void,
): Promise<void> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    if (ctx.token.isCancellationRequested) return;
    const dir = stack.pop()!;
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      const abs = path.join(dir, d.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        const dirUri = childUri(ctx.anchor, rel);
        ctx.output.createDirectory(dirUri);
        stack.push(abs);
      } else if (d.isFile()) {
        const bytes = await fs.readFile(abs);
        const fileUri = childUri(ctx.anchor, rel);
        ensureParent(ctx, fileUri);
        ctx.output.writeFile(fileUri, bytes, { create: true, overwrite: true });
        onFile(rel);
      }
    }
  }
}

function childUri(anchor: vscode.Uri, relPath: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: anchor.scheme,
    path: path.posix.join(anchor.path, relPath),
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
      /* exists */
    }
  }
}

function countEntries(sltOutput: string): number {
  // "-slt" prints one stanza per entry separated by a blank line.
  // We count "Path = " occurrences which are guaranteed one per entry.
  const m = sltOutput.match(/^Path = /gm);
  return m ? m.length : 0;
}

function shortError(stderr: string): string {
  const trimmed = stderr.trim();
  if (trimmed.length === 0) return 'unknown error (empty stderr)';
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}
```

### 3.2 · `src/handlers/lessmsi.ts`

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { getLogger } from '../util/logger.js';
import { ToolchainManager } from '../toolchain/manager.js';

/**
 * MSI deep-extract via lessmsi. Produces:
 *   SourceDir/       — the file tree the installer would lay down
 *   Tables/          — every MSI table dumped as CSV (Property, CustomAction,
 *                     RegistryKey, ServiceInstall, InstallExecuteSequence, …)
 *
 * On non-Windows platforms we fail-soft (returns 'failed' with a message
 * pointing the user at the 7-Zip fallback).
 */
export class LessmsiHandler implements Handler {
  readonly id = 'lessmsi';
  readonly displayName = 'lessmsi MSI extract';
  readonly formats = ['msi'];
  readonly priority = 80;

  constructor(private readonly toolchain: ToolchainManager) {}

  async available(): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    const exe = await this.toolchain.resolve('lessmsi', {
      settingsKey: 'lessmsi.path',
    });
    return exe !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await this.toolchain.resolve('lessmsi', {
      settingsKey: 'lessmsi.path',
    });
    if (!exe) {
      return {
        kind: 'failed',
        message: 'lessmsi not available on this platform — use 7-Zip fallback',
      };
    }

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-msi-'));
    try {
      ctx.progress.report({ message: 'extracting MSI with lessmsi…', increment: 5 });

      // lessmsi: positional command first ("x"), then MSI, then OUTDIR (with trailing \)
      // The trailing backslash is mandatory per lessmsi's docs; without it the
      // tool interprets the argument as a single file name to write.
      const outDir = tmpRoot.endsWith(path.sep) ? tmpRoot : tmpRoot + path.sep;
      const extract = await run(exe, {
        args: ['x', ctx.uri.fsPath, outDir],
        token: ctx.token,
        timeoutMs: 5 * 60_000,
      });
      if (extract.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (extract.code !== 0) {
        return {
          kind: 'failed',
          message: `lessmsi extraction failed (code ${extract.code}): ${extract.stderr.slice(0, 200)}`,
          diagnostics: { stage: 'extract', code: extract.code, stderr: extract.stderr },
        };
      }

      ctx.progress.report({ message: 'dumping MSI tables…', increment: 40 });

      // Dump the most useful tables for reverse engineering.
      const tablesDir = path.join(tmpRoot, 'Tables');
      await fs.mkdir(tablesDir, { recursive: true });
      const tables = [
        'Property',
        'CustomAction',
        'InstallExecuteSequence',
        'InstallUISequence',
        'RegistryKey',
        'ServiceInstall',
        'ServiceControl',
        'File',
        'Component',
        'Feature',
        'Directory',
        'Binary',
      ];
      for (const t of tables) {
        if (ctx.token.isCancellationRequested) return { kind: 'failed', message: 'cancelled' };
        const tableOut = path.join(tablesDir, `${t}.csv`);
        const r = await run(exe, {
          args: ['/t', t, ctx.uri.fsPath, tableOut],
          token: ctx.token,
          timeoutMs: 60_000,
        });
        if (r.code !== 0) {
          // Many tables are optional; missing-table errors are non-fatal.
          logger.debug(`lessmsi /t ${t}: code=${r.code}`);
        }
      }

      ctx.progress.report({ message: 'ingesting…', increment: 30 });

      ctx.output.createDirectory(ctx.anchor);
      await ingestTree(tmpRoot, ctx);

      ctx.progress.report({ message: 'done', increment: 100 });
      return { kind: 'tree' };
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function ingestTree(root: string, ctx: HandlerContext): Promise<void> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    if (ctx.token.isCancellationRequested) return;
    const dir = stack.pop()!;
    for (const d of await fs.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, d.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (d.isSymbolicLink()) continue;
      const uri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, rel),
      });
      if (d.isDirectory()) {
        ctx.output.createDirectory(uri);
        stack.push(abs);
      } else if (d.isFile()) {
        ctx.output.writeFile(uri, await fs.readFile(abs), { create: true, overwrite: true });
      }
    }
  }
}
```

### 3.3 · `src/handlers/innoextract.ts`

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { getLogger } from '../util/logger.js';
import { ToolchainManager } from '../toolchain/manager.js';

/**
 * Inno Setup installer extraction (innoextract 1.9).
 *
 * Produces a tree like:
 *   app/                  — the installed payload
 *   embedded/             — license, before/after install scripts
 *   tmp/                  — uninstaller stub etc.
 *
 * When innoextract reports "unsupported version" (likely for Inno Setup
 * 6.4+ until innoextract publishes a newer release), we return a 'failed'
 * result so the dispatcher can try the next handler (7-Zip best-effort).
 */
export class InnoextractHandler implements Handler {
  readonly id = 'innoextract';
  readonly displayName = 'innoextract Inno Setup extract';
  readonly formats = ['inno-installer'];
  readonly priority = 90;

  constructor(private readonly toolchain: ToolchainManager) {}

  async available(): Promise<boolean> {
    const exe = await this.toolchain.resolve('innoextract', {
      settingsKey: 'innoextract.path',
    });
    return exe !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    const exe = await this.toolchain.resolve('innoextract', {
      settingsKey: 'innoextract.path',
    });
    if (!exe) return { kind: 'failed', message: 'innoextract not resolvable' };

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-inno-'));
    try {
      ctx.progress.report({ message: 'analyzing Inno Setup installer…', increment: 3 });

      // Sanity check + version probe; innoextract -i prints "Inno Setup x.y.z files"
      // for supported installers, or "Unexpected setup data version" otherwise.
      const probe = await run(exe, {
        args: ['--info', '--silent', ctx.uri.fsPath],
        token: ctx.token,
        timeoutMs: 30_000,
      });
      if (probe.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (probe.code !== 0 || /unexpected setup data version/i.test(probe.stderr)) {
        logger.warn(`innoextract probe failed: ${probe.stderr.slice(0, 300)}`);
        return {
          kind: 'failed',
          message: `unsupported Inno Setup version — falling back to 7-Zip best-effort`,
          diagnostics: { stage: 'probe', stderr: probe.stderr },
        };
      }

      ctx.progress.report({ message: 'extracting…', increment: 10 });

      let lastPercent = 0;
      const extract = await run(exe, {
        args: ['--extract', '--output-dir', tmpRoot, '--progress=1', ctx.uri.fsPath],
        token: ctx.token,
        timeoutMs: 30 * 60_000,
        onStdout: (chunk) => {
          const m = chunk.match(/(\d{1,3})%/);
          if (m) {
            const p = Math.min(99, parseInt(m[1]!, 10));
            if (p > lastPercent) {
              ctx.progress.report({
                message: `extracting… ${p}%`,
                increment: p - lastPercent,
              });
              lastPercent = p;
            }
          }
        },
      });
      if (extract.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (extract.code !== 0) {
        return {
          kind: 'failed',
          message: `innoextract failed (code ${extract.code}): ${extract.stderr.slice(0, 200)}`,
        };
      }

      ctx.output.createDirectory(ctx.anchor);
      await ingestTree(tmpRoot, ctx);

      // If we have a script file, offer to open it.
      const scriptUri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, 'app/install_script.iss'),
      });
      ctx.progress.report({ message: 'done', increment: 100 });
      return { kind: 'tree', primaryUri: scriptUri, language: 'ini' };
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function ingestTree(root: string, ctx: HandlerContext): Promise<void> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    if (ctx.token.isCancellationRequested) return;
    const dir = stack.pop()!;
    for (const d of await fs.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, d.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (d.isSymbolicLink()) continue;
      const uri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, rel),
      });
      if (d.isDirectory()) {
        ctx.output.createDirectory(uri);
        stack.push(abs);
      } else if (d.isFile()) {
        ctx.output.writeFile(uri, await fs.readFile(abs), { create: true, overwrite: true });
      }
    }
  }
}
```

### 3.4 · `src/handlers/uefi-extract.ts`

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { ToolchainManager } from '../toolchain/manager.js';

/**
 * UEFIExtract handler — parses UEFI BIOS images into their FFS volume / file
 * / section tree. Output is a single directory `<image>.dump/` next to the
 * source; we redirect that to a temp dir and then ingest into the memfs.
 */
export class UefiExtractHandler implements Handler {
  readonly id = 'uefi-extract';
  readonly displayName = 'UEFIExtract firmware tree';
  readonly formats = ['firmware-uefi'];
  readonly priority = 80;

  constructor(private readonly toolchain: ToolchainManager) {}

  async available(): Promise<boolean> {
    const exe = await this.toolchain.resolve('uefiextract', {
      settingsKey: 'uefiextract.path',
    });
    return exe !== undefined;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const exe = await this.toolchain.resolve('uefiextract', {
      settingsKey: 'uefiextract.path',
    });
    if (!exe) return { kind: 'failed', message: 'UEFIExtract not resolvable' };

    // UEFIExtract writes to "<imagepath>.dump/" — so we must copy the image
    // into a temp dir to control the output location.
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-uefi-'));
    try {
      ctx.progress.report({ message: 'staging firmware image…', increment: 3 });
      const stagedImage = path.join(tmpRoot, path.basename(ctx.uri.fsPath));
      await fs.copyFile(ctx.uri.fsPath, stagedImage);

      ctx.progress.report({ message: 'running UEFIExtract…', increment: 7 });
      const r = await run(exe, {
        args: [stagedImage, 'all'],
        token: ctx.token,
        timeoutMs: 10 * 60_000,
      });
      if (r.cancelled) return { kind: 'failed', message: 'cancelled' };
      if (r.code !== 0) {
        return {
          kind: 'failed',
          message: `UEFIExtract failed (code ${r.code}): ${r.stderr.slice(0, 200)}`,
          diagnostics: { code: r.code, stderr: r.stderr, stdout: r.stdout },
        };
      }

      const dumpDir = `${stagedImage}.dump`;
      const dumpStat = await fs.stat(dumpDir).catch(() => undefined);
      if (!dumpStat?.isDirectory()) {
        return {
          kind: 'failed',
          message: 'UEFIExtract reported success but no dump directory was produced',
        };
      }

      ctx.output.createDirectory(ctx.anchor);
      ctx.progress.report({ message: 'ingesting FFS tree…', increment: 50 });
      await ingestTree(dumpDir, ctx);
      ctx.progress.report({ message: 'done', increment: 100 });
      return { kind: 'tree' };
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function ingestTree(root: string, ctx: HandlerContext): Promise<void> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    if (ctx.token.isCancellationRequested) return;
    const dir = stack.pop()!;
    for (const d of await fs.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, d.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (d.isSymbolicLink()) continue;
      const uri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, rel),
      });
      if (d.isDirectory()) {
        ctx.output.createDirectory(uri);
        stack.push(abs);
      } else if (d.isFile()) {
        ctx.output.writeFile(uri, await fs.readFile(abs), { create: true, overwrite: true });
      }
    }
  }
}
```

### 3.5 · `src/handlers/cabextract.ts`

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { run } from '../util/process.js';
import { which } from '../util/which.js';

/**
 * CAB fallback. 7-Zip handles most CABs natively; this handler is the
 * second-pass for CABs that fail 7-Zip (rare — usually corrupted LZX
 * streams). We resolve `cabextract` from $PATH only; there is no
 * upstream prebuilt Windows binary, so on Windows we additionally
 * try `expand.exe` (Windows system tool) before declaring defeat.
 */
export class CabExtractHandler implements Handler {
  readonly id = 'cabextract';
  readonly displayName = 'cabextract CAB fallback';
  readonly formats = ['cab'];
  readonly priority = 30; // below sevenzip's 50

  async available(): Promise<boolean> {
    return (
      (await which('cabextract')) !== undefined ||
      (process.platform === 'win32' && (await which('expand')) !== undefined)
    );
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-cab-'));
    try {
      ctx.progress.report({ message: 'trying cabextract…', increment: 5 });

      let usedTool: 'cabextract' | 'expand' | undefined;
      let lastError = '';

      const cabexe = await which('cabextract');
      if (cabexe) {
        const r = await run(cabexe, {
          args: ['-d', tmpRoot, ctx.uri.fsPath],
          token: ctx.token,
          timeoutMs: 5 * 60_000,
        });
        if (r.cancelled) return { kind: 'failed', message: 'cancelled' };
        if (r.code === 0) {
          usedTool = 'cabextract';
        } else {
          lastError = r.stderr;
        }
      }

      if (!usedTool && process.platform === 'win32') {
        const expandExe = await which('expand');
        if (expandExe) {
          ctx.progress.report({ message: 'falling back to expand.exe…', increment: 10 });
          // expand -F:* SRC DEST
          const r = await run(expandExe, {
            args: ['-F:*', ctx.uri.fsPath, tmpRoot],
            token: ctx.token,
            timeoutMs: 5 * 60_000,
          });
          if (r.cancelled) return { kind: 'failed', message: 'cancelled' };
          if (r.code === 0) {
            usedTool = 'expand';
          } else {
            lastError = r.stderr || r.stdout;
          }
        }
      }

      if (!usedTool) {
        return {
          kind: 'failed',
          message: `CAB extraction failed: ${lastError.slice(0, 200) || 'no tool available'}`,
        };
      }

      ctx.output.createDirectory(ctx.anchor);
      ctx.progress.report({ message: `ingesting (${usedTool})…`, increment: 50 });
      await ingestTree(tmpRoot, ctx);
      ctx.progress.report({ message: 'done', increment: 100 });
      return { kind: 'tree' };
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function ingestTree(root: string, ctx: HandlerContext): Promise<void> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    if (ctx.token.isCancellationRequested) return;
    const dir = stack.pop()!;
    for (const d of await fs.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, d.name);
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (d.isSymbolicLink()) continue;
      const uri = vscode.Uri.from({
        scheme: ctx.anchor.scheme,
        path: path.posix.join(ctx.anchor.path, rel),
      });
      if (d.isDirectory()) {
        ctx.output.createDirectory(uri);
        stack.push(abs);
      } else if (d.isFile()) {
        ctx.output.writeFile(uri, await fs.readFile(abs), { create: true, overwrite: true });
      }
    }
  }
}
```

### 3.6 · `src/handlers/docker-image.ts`

Pure-Node implementation — no external binary required.

Reference: the on-disk format of `docker save` is documented by Docker's
own [Image Spec v1 / OCI Image Layout]. Specifically, `docker save -o`
produces an uncompressed tar archive containing, at the top level:

```
manifest.json         # array of {Config, RepoTags, Layers[]}
repositories          # legacy v1.0 metadata (ignored)
<hash>.json           # one per image: the image config blob
<hash>/layer.tar      # one per layer (Docker v1.1 style)
                  OR
blobs/sha256/<hash>   # OCI-style layout (Docker v25+, BuildKit)
index.json            # OCI index (only if OCI layout)
oci-layout            # OCI layout marker
```

We parse `manifest.json` (or `index.json` + per-blob lookup) to
enumerate layers, then ingest each layer's tar contents into a
per-layer subdirectory in the memfs.

```ts
import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createReadStream } from 'node:fs';
import { extract as tarExtract } from 'tar-stream';
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import type { Handler, HandlerContext, HandlerResult } from '../dispatcher/types.js';
import { getLogger } from '../util/logger.js';

interface DockerManifestEntry {
  Config: string;
  RepoTags: string[] | null;
  Layers: string[];
}

/**
 * Native Docker / OCI image tar parser. No external binary.
 *
 * Phase 1: stream-extract the outer .tar into an in-memory map name → bytes.
 * Phase 2: parse manifest.json (Docker v1.2) or index.json (OCI 1.x).
 * Phase 3: for each layer, gunzip if needed, then extract into
 *          `layers/<short-hash>/` inside the memfs anchor.
 */
export class DockerImageHandler implements Handler {
  readonly id = 'docker-image';
  readonly displayName = 'Docker image tar';
  readonly formats = ['docker-image-tar'];
  readonly priority = 100;

  async available(): Promise<boolean> {
    return true;
  }

  async run(ctx: HandlerContext): Promise<HandlerResult> {
    const logger = getLogger();
    ctx.progress.report({ message: 'reading outer tar…', increment: 5 });
    const entries = await readTarToMap(ctx.uri.fsPath);
    logger.info(`docker-image: ${entries.size} entries in outer tar`);

    ctx.output.createDirectory(ctx.anchor);

    // 1) Try Docker v1.2 manifest.json first.
    const manifestRaw = entries.get('manifest.json');
    let manifests: DockerManifestEntry[] | undefined;
    if (manifestRaw) {
      try {
        manifests = JSON.parse(Buffer.from(manifestRaw).toString('utf8'));
      } catch (err) {
        logger.warn(`manifest.json parse failed: ${(err as Error).message}`);
      }
    }

    let primaryConfigUri: vscode.Uri | undefined;
    let processedLayers = 0;
    let totalLayers = 0;

    if (manifests && Array.isArray(manifests)) {
      totalLayers = manifests.reduce((n, m) => n + (m.Layers?.length ?? 0), 0) || 1;
      for (const m of manifests) {
        // Write the config blob
        const cfgBytes = entries.get(m.Config);
        if (cfgBytes) {
          const cfgUri = childUri(ctx.anchor, m.Config);
          ensureParent(ctx, cfgUri);
          ctx.output.writeFile(cfgUri, cfgBytes, { create: true, overwrite: true });
          if (!primaryConfigUri) primaryConfigUri = cfgUri;
        }
        for (const layerName of m.Layers ?? []) {
          if (ctx.token.isCancellationRequested) {
            return { kind: 'failed', message: 'cancelled' };
          }
          const layerBytes = entries.get(layerName);
          if (!layerBytes) {
            logger.warn(`layer missing in tar: ${layerName}`);
            continue;
          }
          await ingestLayer(ctx, layerName, layerBytes);
          processedLayers++;
          ctx.progress.report({
            message: `layer ${processedLayers}/${totalLayers}`,
            increment: (1 / totalLayers) * 80,
          });
        }
      }
    } else {
      // 2) OCI fallback: index.json + blobs/sha256/<hash>
      const indexRaw = entries.get('index.json');
      if (!indexRaw) {
        return {
          kind: 'failed',
          message: 'neither manifest.json nor index.json found — not a Docker / OCI image tar',
        };
      }
      // For brevity we ingest every blob as-is and let the user navigate.
      // A full OCI walk would parse index → manifest → config → layers; we
      // skip that complexity in the scaffold because the dumped tree is
      // already useful.
      for (const [name, bytes] of entries) {
        if (ctx.token.isCancellationRequested) {
          return { kind: 'failed', message: 'cancelled' };
        }
        const uri = childUri(ctx.anchor, name);
        ensureParent(ctx, uri);
        ctx.output.writeFile(uri, bytes, { create: true, overwrite: true });
        if (!primaryConfigUri && name === 'index.json') primaryConfigUri = uri;
      }
    }

    ctx.progress.report({ message: 'done', increment: 100 });
    return {
      kind: 'tree',
      primaryUri: primaryConfigUri,
      language: 'json',
    };
  }
}

/** Read every tar entry into memory. Suitable for image tarballs (usually <2 GiB). */
async function readTarToMap(fsPath: string): Promise<Map<string, Uint8Array>> {
  return await new Promise<Map<string, Uint8Array>>((resolve, reject) => {
    const out = new Map<string, Uint8Array>();
    const extractor = tarExtract();
    extractor.on('entry', (header, stream, next) => {
      if (header.type !== 'file') {
        stream.resume();
        stream.on('end', next);
        return;
      }
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        out.set(header.name, Buffer.concat(chunks));
        next();
      });
      stream.on('error', reject);
    });
    extractor.on('finish', () => resolve(out));
    extractor.on('error', reject);
    createReadStream(fsPath).pipe(extractor);
  });
}

async function ingestLayer(
  ctx: HandlerContext,
  layerName: string,
  layerBytes: Uint8Array,
): Promise<void> {
  // Layer can be:
  //   - raw .tar  (docker v1.x)
  //   - .tar.gz  (compressed, hash-named)
  //   - zstd  (modern OCI; we do not yet decompress zstd natively here)
  const short = layerName.replace(/[/\\]/g, '_').slice(0, 64);
  const layerAnchor = childUri(ctx.anchor, `layers/${short}`);
  ctx.output.createDirectory(layerAnchor);

  // Heuristic: gzip if first two bytes are 0x1F 0x8B; otherwise treat as tar.
  const isGz = layerBytes[0] === 0x1f && layerBytes[1] === 0x8b;
  await new Promise<void>((resolve, reject) => {
    const extractor = tarExtract();
    extractor.on('entry', (header, stream, next) => {
      if (header.type === 'directory') {
        const dirUri = childUri(layerAnchor, header.name);
        try {
          ctx.output.createDirectory(dirUri);
        } catch {
          /* exists */
        }
        stream.resume();
        stream.on('end', next);
        return;
      }
      if (header.type !== 'file') {
        stream.resume();
        stream.on('end', next);
        return;
      }
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const fileUri = childUri(layerAnchor, header.name);
        ensureParent(ctx, fileUri);
        ctx.output.writeFile(fileUri, Buffer.concat(chunks), {
          create: true,
          overwrite: true,
        });
        next();
      });
      stream.on('error', reject);
    });
    extractor.on('finish', resolve);
    extractor.on('error', reject);

    const source = Readable.from([Buffer.from(layerBytes)]);
    if (isGz) {
      source.pipe(createGunzip()).pipe(extractor);
    } else {
      source.pipe(extractor);
    }
  });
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
      /* exists */
    }
  }
}
```

Note: the handler depends on `tar-stream` (MIT) which is already a
transitive dependency of common npm tooling and is the minimal pure-JS
tar parser available. We rely on Node's built-in `zlib.createGunzip`
for gzip layers; zstd-compressed layers (an OCI-only optimization) fall
back to the `sevenzip` handler.

---

## 4 · Manifest fragment

See `docs/plans/manifest-fragments/tier4.json` for the full
`Partial<ToolManifest>` fragment to merge into
`src/toolchain/manifest.ts`. Notable shape choices:

- `sevenzip` entry on `win32-x64` uses the `7zXXXX-x64.exe` installer
  (`archive: 'none'`). The toolchain manager already supports the
  `'none'` archive kind (verified in
  `src/toolchain/manager.ts`, lines 126-133). Post-download we run the
  installer in silent mode (`/S`) via a small post-install hook to be
  added to `manager.ts` (out of scope for Tier-4 but documented as a
  follow-up).
- On Linux/macOS the `sevenzip` entry uses the upstream `.tar.xz` which
  Node cannot extract without a third-party library; the toolchain
  manager's deferred-extractor path returns `undefined` today, so we
  ship a small `tarxz` extractor stub (using `lzma-native` or
  `xz-decompress`) as a follow-up. Marked `[VERIFY: extractor]`.
- `innoextract` entry uses the GitHub-hosted `1.9-windows.zip`
  (`archive: 'zip'`); we will need a tiny `zip` extractor in the
  toolchain manager (or reuse `fflate`'s `unzipSync`, already a
  dependency per `zip-based.ts`).
- `uefiextract` entry has all three desktop platforms with their gh-
  reported sha256 digests.
- `lessmsi` entry is `win32-x64` only.
- `cabextract` entry is omitted (no upstream prebuilt Windows binary;
  see §2.10).

---

## 5 · Pre-flight checklist

| Item                                                                                | Status |
|-------------------------------------------------------------------------------------|--------|
| 7-Zip 26.01 Windows installer sha256 computed                                       | ✅     |
| 7-Zip 26.01 extras 7z sha256 computed                                               | ✅     |
| 7-Zip license terms reviewed for redistribution                                     | ✅     |
| 7-Zip Linux/macOS tarball sha256 verified                                           | ⚠ ([VERIFY: not yet fetched; URL pattern confirmed]) |
| lessmsi v2.12.9 sha256 from gh asset digest matches local download                  | ✅     |
| innoextract 1.9 Windows zip sha256 computed                                         | ✅     |
| innoextract handles Inno Setup ≤6.1 only — fallback documented                      | ⚠     |
| UEFITool A74 win64 sha256 matches gh asset digest                                   | ✅     |
| UEFITool A74 linux / mac sha256 captured                                            | ✅     |
| binwalk v3.1.0 has zero release assets — no auto-download path                      | ⚠     |
| unblob 26.3.30 wheels are Linux/macOS only — Windows uses Docker                    | ⚠     |
| dive v0.13.1 Windows sha256 sourced from official checksums.txt                     | ✅     |
| qemu-img bundling rejected; resolve via `which` only                                | ✅     |
| cabextract has no upstream Windows binary; fall back to `expand.exe`                | ✅     |
| MSIX / AppX confirmed as ZIP-based (handled by Tier-3 `ZipBasedHandler`)            | ✅ (per `src/handlers/zip-based.ts` registering `msix`) |
| Docker image tar handler is pure-Node (`tar-stream` + `zlib`)                       | ✅     |
| Toolchain manager supports `archive: 'none'` (raw binary)                           | ✅ (verified in `manager.ts:126-133`) |
| Toolchain manager extraction for `'zip'` / `'tar.gz'` / `'tar.xz'` deferred         | ❌ (must be implemented before Tier-4 ships) |
| Silent-install hook for 7-Zip `.exe` installer                                      | ❌ (follow-up to `manager.ts`) |
| Third-party notices entries for 7-Zip, lessmsi, innoextract, UEFITool, tar-stream   | ❌ (follow-up to `THIRD_PARTY_NOTICES.md`) |

Legend: ✅ done · ⚠ documented with constraint · ❌ blocker, must be
done before Tier-4 reaches "available".
