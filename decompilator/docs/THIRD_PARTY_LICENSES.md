# Third-Party Licenses

This extension is MIT. It wraps third-party tools, each retaining its own
license. Tools dispatched as **separate processes** (`child_process.spawn(...)`)
are independent works — invoking a GPL'd binary as a subprocess does not relicense
this extension.

## In-process libraries

Since 0.2.0 the packaged extension bundles no third-party library: ZIP, CRX,
asar and Android binary XML are read by the extension's own code.

| Library | License | Repo | Note |
|---|---|---|---|
| webcrack | MIT | https://github.com/j4k0xb/webcrack | optional dependency, used only when running from a source checkout; not in the packaged extension |

## Tools to be fetched on demand to `globalStorageUri/toolchain/` (planned)

Automatic download is not wired up yet. Today JADX, Vineflower and CFR are
placed in that folder by the user. URLs and sha256 pins will live in
`src/core/toolchain/manifest.ts`.

| Tool | License | Used for | Distribution |
|---|---|---|---|
| 7-Zip (`7zz`) | LGPL-2.1+ with unRAR exception | ISO, CAB, NSIS, RPM, DEB, 7z, ZIP, TAR/GZ/BZ2/XZ, partial DMG | shell-out only |
| lessmsi | Apache-2.0 | MSI deep extract | shell-out |
| innoextract | zlib | Inno Setup `.exe` | shell-out |
| UEFIExtract / UEFIFind | BSD-2-Clause | UEFI / BIOS firmware | shell-out |
| wabt (`wasm-decompile`, `wasm2wat`, `wasm-objdump`) | Apache-2.0 | `.wasm` to C-like pseudo-source | shell-out |
| wasm-tools | Apache-2.0 with LLVM-exception | WASM Component Model | shell-out |
| Vineflower | Apache-2.0 | `.class` / `.jar` decompile | shell-out |
| CFR | MIT-style | Java decompile fallback | shell-out |
| JADX | Apache-2.0 | `.apk` / `.aab` / `.dex` decompile | shell-out |
| dex2jar | Apache-2.0 | `.apk` → `.jar` conversion | shell-out |
| nuitka-extractor | MIT | Nuitka EXE asset extraction (NOT decompile) | shell-out |
| unluac | MIT | Lua 5.0–5.4 bytecode | shell-out |

## Tools to be fetched on demand (GPL — shell-out only, never linked)

| Tool | License | Used for |
|---|---|---|
| pycdc / pycdas | GPL-3.0 | Python bytecode (`.pyc`/`.pyo` Py 1.0–3.12) |
| pyinstxtractor-ng | GPL-3.0 | PyInstaller-packed EXE unpack |
| pylingual | GPL-3.0 | ML-augmented Python decompile (Py 3.10+) |
| uncompyle6 | GPL-3.0 | Python ≤3.8 fallback |
| decompyle3 | GPL-3.0 | Python 3.7/3.8 fallback |
| binwalk v3 | MIT | (categorized here so we're explicit — actually permissive) |

## Tools assumed user-installed (commercial or heavyweight)

| Tool | License | Why user-supplied |
|---|---|---|
| Ghidra | Apache-2.0 | Multi-hundred-MB; NSA distributes |
| IDA Pro | commercial | per-seat license |
| Binary Ninja | commercial | per-seat license |
| ILSpyCmd / ILSpy | MIT | distributed via `dotnet tool` |
| Java 17+ JRE | GPL+CE | platform install |
| Python 3.10+ | PSF | platform install |
| Docker (for unblob) | Apache-2.0 | container runtime |

## How we comply with each

- **MIT / Apache / BSD / zlib / ISC**: free to redistribute the binary; attribution preserved in this file and in the per-tool subfolder in globalStorage when we download.
- **LGPL (7-Zip, cabextract)**: distributed as separate binaries with their source URLs documented here; we do not statically link them.
- **GPL (pycdc, pylingual, pyinstxtractor-ng, JADX-formerly, qemu-img, dnSpyEx)**: invoked exclusively as separate processes. No GPL code linked into this extension.
- **Commercial (IDA Pro, Binary Ninja)**: user supplies their own install.

If you spot a license issue, please open an issue.
