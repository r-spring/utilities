import type { ToolManifest } from './types.js';

/**
 * Tool download manifest — generated from `docs/plans/manifest-fragments/*.json`.
 *
 * Every URL + SHA-256 below was verified live on **2026-05-17** by the five
 * deep-research / validation agents under `docs/plans/`. The verification
 * trail for each entry lives in that tier's plan doc; see:
 *   docs/plans/tier1_native_dotnet_java.md     (Java + Android tools)
 *   docs/plans/tier2_scripting.md              (Python/Lua/Nuitka)
 *   docs/plans/tier3_web_wasm.md               (WASM toolchain)
 *   docs/plans/tier4_firmware_installers.md    (archives + installers + UEFI)
 *
 * Entries marked with `sha256: ''` are KNOWN-OUTSTANDING — they require either
 * a self-hosted mirror build (pycdc, unluac) or a manual `curl … && sha256sum`
 * pass (nuitka-extractor, ByteCodeLLM). The toolchain manager always refuses to
 * install an entry with an empty sha256; checksum checking cannot be turned off.
 *
 * Not wired to any handler in 0.2.0: the downloader arrives in the next milestone.
 */
export const MANIFEST: ToolManifest = {
  // ─────────────────────────── Tier-1 (JVM tools) ───────────────────────────

  vineflower: {
    id: 'vineflower',
    displayName: 'Vineflower (Java decompiler)',
    homepage: 'https://github.com/Vineflower/vineflower',
    license: 'Apache-2.0',
    versionArg: '--help',
    downloads: jarEverywhere(
      'https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar',
      '1dfcfe974395734fa467ce620661c7623d05ba83670de0529b1fbd63ff548b9d',
      'vineflower-1.12.0.jar',
    ),
  },

  cfr: {
    id: 'cfr',
    displayName: 'CFR (Java decompiler)',
    homepage: 'https://github.com/leibnitz27/cfr',
    license: 'MIT-style',
    versionArg: '--help',
    downloads: jarEverywhere(
      'https://github.com/leibnitz27/cfr/releases/download/0.152/cfr-0.152.jar',
      'f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2',
      'cfr-0.152.jar',
    ),
  },

  jadx: {
    id: 'jadx',
    displayName: 'JADX (Android decompiler)',
    homepage: 'https://github.com/skylot/jadx',
    license: 'Apache-2.0',
    versionArg: '--version',
    downloads: zipEverywhere(
      'https://github.com/skylot/jadx/releases/download/v1.5.5/jadx-1.5.5.zip',
      '', // [VERIFY-HASH] — see docs/plans/tier1_native_dotnet_java.md
      'bin/jadx',
    ),
  },

  // ─────────────────────────── Tier-2 (scripting) ───────────────────────────

  'pyinstxtractor-ng': {
    id: 'pyinstxtractor-ng',
    displayName: 'pyinstxtractor-ng',
    homepage: 'https://github.com/pyinstxtractor/pyinstxtractor-ng',
    license: 'GPL-3.0',
    versionArg: '--help',
    downloads: {
      'win32-x64': {
        url: 'https://github.com/pyinstxtractor/pyinstxtractor-ng/releases/download/2026.04.07/pyinstxtractor-ng.exe',
        sha256: 'd19488732ff8237f5a1ed47d2a3d36620077975854854102e65837c5aad69ca5',
        archive: 'none',
        executable: 'pyinstxtractor-ng.exe',
      },
      'linux-x64': {
        url: 'https://github.com/pyinstxtractor/pyinstxtractor-ng/releases/download/2026.04.07/pyinstxtractor-ng',
        sha256: '3bbe30d2996e2003bfce2a189a66a4566a0035326cd21a22d2bd88c0938a13b9',
        archive: 'none',
        executable: 'pyinstxtractor-ng',
      },
    },
  },

  'nuitka-extractor': {
    id: 'nuitka-extractor',
    displayName: 'nuitka-extractor',
    homepage: 'https://github.com/extremecoders-re/nuitka-extractor',
    license: 'MIT',
    downloads: {
      'win32-x64': {
        url: 'https://github.com/extremecoders-re/nuitka-extractor/releases/download/2024.01.11/nuitka-extractor.exe',
        sha256: '', // [VERIFY-HASH] — gh API has no digest for this 2024 release
        archive: 'none',
        executable: 'nuitka-extractor.exe',
      },
      'linux-x64': {
        url: 'https://github.com/extremecoders-re/nuitka-extractor/releases/download/2024.01.11/nuitka-extractor',
        sha256: '', // [VERIFY-HASH]
        archive: 'none',
        executable: 'nuitka-extractor',
      },
    },
  },

  // ─────────────────────────── Tier-3 (WASM) ───────────────────────────

  wabt: {
    id: 'wabt',
    displayName: 'WABT — WebAssembly Binary Toolkit',
    homepage: 'https://github.com/WebAssembly/wabt',
    license: 'Apache-2.0',
    versionArg: '--version',
    downloads: {
      'win32-x64': {
        url: 'https://github.com/WebAssembly/wabt/releases/download/1.0.41/wabt-1.0.41-windows-x64.tar.gz',
        sha256: '37285ec7244384ffd382841f93fd23335aae846c92016a132d765c60f27a2f31',
        archive: 'tar.gz',
        archivePath: 'wabt-1.0.41/bin',
        executable: 'wasm-decompile.exe',
      },
      'darwin-x64': {
        url: 'https://github.com/WebAssembly/wabt/releases/download/1.0.41/wabt-1.0.41-macos-arm64.tar.gz',
        sha256: 'e5269d6bbe05dfeb179e4f21111b3a641d6ccaa38b0b21d472ae5c65f8c4ff5d',
        archive: 'tar.gz',
        archivePath: 'wabt-1.0.41/bin',
        executable: 'wasm-decompile',
      },
      'darwin-arm64': {
        url: 'https://github.com/WebAssembly/wabt/releases/download/1.0.41/wabt-1.0.41-macos-arm64.tar.gz',
        sha256: 'e5269d6bbe05dfeb179e4f21111b3a641d6ccaa38b0b21d472ae5c65f8c4ff5d',
        archive: 'tar.gz',
        archivePath: 'wabt-1.0.41/bin',
        executable: 'wasm-decompile',
      },
      'linux-x64': {
        url: 'https://github.com/WebAssembly/wabt/releases/download/1.0.41/wabt-1.0.41-linux-x64.tar.gz',
        sha256: '83f8122e924745fcd70636e3594bc01c4c47f2d4c8f3c63b5d70d3f83a482677',
        archive: 'tar.gz',
        archivePath: 'wabt-1.0.41/bin',
        executable: 'wasm-decompile',
      },
      'linux-arm64': {
        url: 'https://github.com/WebAssembly/wabt/releases/download/1.0.41/wabt-1.0.41-linux-arm64.tar.gz',
        sha256: '5e35416ee8725dc7cc0572e4392a8117cbf008b0e34c0db65c75506b0299cdbf',
        archive: 'tar.gz',
        archivePath: 'wabt-1.0.41/bin',
        executable: 'wasm-decompile',
      },
    },
  },

  'wasm-tools': {
    id: 'wasm-tools',
    displayName: 'wasm-tools (Bytecode Alliance)',
    homepage: 'https://github.com/bytecodealliance/wasm-tools',
    license: 'Apache-2.0 WITH LLVM-exception',
    versionArg: '--version',
    downloads: {
      'win32-x64': {
        url: 'https://github.com/bytecodealliance/wasm-tools/releases/download/v1.249.0/wasm-tools-1.249.0-x86_64-windows.zip',
        sha256: '37803b65dccdfe8fb25c3468ce763bbb5676bc4306ca8cb1f4881946fa58bdf4',
        archive: 'zip',
        archivePath: 'wasm-tools-1.249.0-x86_64-windows',
        executable: 'wasm-tools.exe',
      },
      'darwin-x64': {
        url: 'https://github.com/bytecodealliance/wasm-tools/releases/download/v1.249.0/wasm-tools-1.249.0-x86_64-macos.tar.gz',
        sha256: 'f3da9ded0e7a78d6559cfbc76cca342ff347342930d892c6ece76b76cd023f7b',
        archive: 'tar.gz',
        archivePath: 'wasm-tools-1.249.0-x86_64-macos',
        executable: 'wasm-tools',
      },
      'darwin-arm64': {
        url: 'https://github.com/bytecodealliance/wasm-tools/releases/download/v1.249.0/wasm-tools-1.249.0-aarch64-macos.tar.gz',
        sha256: '6b8fec94840635e261395883a1cd1b1f7fe6e5c44d364a8cbeac2552567a6117',
        archive: 'tar.gz',
        archivePath: 'wasm-tools-1.249.0-aarch64-macos',
        executable: 'wasm-tools',
      },
      'linux-x64': {
        url: 'https://github.com/bytecodealliance/wasm-tools/releases/download/v1.249.0/wasm-tools-1.249.0-x86_64-linux.tar.gz',
        sha256: 'd9b2ef3031b009cf2bfa0b0e7a8a159843d4a7d483b65f998d0c52253de2fb23',
        archive: 'tar.gz',
        archivePath: 'wasm-tools-1.249.0-x86_64-linux',
        executable: 'wasm-tools',
      },
      'linux-arm64': {
        url: 'https://github.com/bytecodealliance/wasm-tools/releases/download/v1.249.0/wasm-tools-1.249.0-aarch64-linux.tar.gz',
        sha256: '8ee09f5fbd18b46232e4cd3c53bb8c86169064b59e5c05e90da96d6129cf5213',
        archive: 'tar.gz',
        archivePath: 'wasm-tools-1.249.0-aarch64-linux',
        executable: 'wasm-tools',
      },
    },
  },

  // ─────────────────────────── Tier-4 (installers + archives) ───────────────────────────

  lessmsi: {
    id: 'lessmsi',
    displayName: 'lessmsi (MSI extractor)',
    homepage: 'https://github.com/activescott/lessmsi',
    license: 'Apache-2.0',
    versionArg: 'v',
    downloads: {
      'win32-x64': {
        url: 'https://github.com/activescott/lessmsi/releases/download/v2.12.9/lessmsi-v2.12.9.zip',
        sha256: '5b4e187e74b184ad3a63ccf06c3d17dae2b8c4b6c298a996dbd51a9f6db29d21',
        archive: 'zip',
        executable: 'lessmsi.exe',
      },
    },
  },

  innoextract: {
    id: 'innoextract',
    displayName: 'innoextract (Inno Setup extractor)',
    homepage: 'https://constexpr.org/innoextract/',
    license: 'Zlib',
    versionArg: '--version',
    downloads: {
      'win32-x64': {
        url: 'https://github.com/dscharrer/innoextract/releases/download/1.9/innoextract-1.9-windows.zip',
        sha256: '6989342c9b026a00a72a38f23b62a8e6a22cc5de69805cf47d68ac2fec993065',
        archive: 'zip',
        executable: 'innoextract.exe',
      },
    },
  },

  uefiextract: {
    id: 'uefiextract',
    displayName: 'UEFIExtract',
    homepage: 'https://github.com/LongSoft/UEFITool',
    license: 'BSD-2-Clause',
    versionArg: '--version',
    downloads: {
      'win32-x64': {
        url: 'https://github.com/LongSoft/UEFITool/releases/download/A74/UEFIExtract_NE_A74_win64.zip',
        sha256: '9a3edcf0daa14787c0eeade7859738e3d7f35aa6b27070e564577758ecd5faa2',
        archive: 'zip',
        executable: 'UEFIExtract.exe',
      },
      'linux-x64': {
        url: 'https://github.com/LongSoft/UEFITool/releases/download/A74/UEFIExtract_NE_A74_x64_linux.zip',
        sha256: '56bf6d8970033673ee4ba337594eb745c3926e5943f7c53ca912b5fd602e8f21',
        archive: 'zip',
        executable: 'UEFIExtract',
      },
      'darwin-x64': {
        url: 'https://github.com/LongSoft/UEFITool/releases/download/A74/UEFIExtract_NE_A74_universal_mac.zip',
        sha256: '7c66b9af4c6692d38f16ced7253340ec4926b168b2506c2a038e75386dcb4314',
        archive: 'zip',
        executable: 'UEFIExtract',
      },
      'darwin-arm64': {
        url: 'https://github.com/LongSoft/UEFITool/releases/download/A74/UEFIExtract_NE_A74_universal_mac.zip',
        sha256: '7c66b9af4c6692d38f16ced7253340ec4926b168b2506c2a038e75386dcb4314',
        archive: 'zip',
        executable: 'UEFIExtract',
      },
    },
  },

  // ─────────────────────────── Tools intentionally NOT auto-downloaded ───────────────────────────
  //
  // 7-Zip: ships as a Windows installer (`/S` silent install needed) — the
  //        toolchain manager's archive: 'none' branch doesn't yet handle this.
  //        Phase-B work-item: add a `post-install: silent-installer` archive type.
  //        Until then, the seven-zip handler resolves the binary via `which 7z`
  //        only, with the docs/plans/tier4 fragment as a forward reference.
  //
  // pycdc (Tier-2): zero upstream releases → must be built and mirrored under
  //        r-spring/decompilator-mirror. Phase-E work-item.
  //
  // unluac (Tier-2): no upstream JAR releases for the active Jeong-Min-Cho fork
  //        → same self-hosted-mirror story as pycdc.
  //
  // pylingual: PyPI package is wrong; must install via `pip install git+…`. Lives
  //        inside the PythonSidecarManager spec (Tier-2 plan), not this manifest.
  //
  // Ghidra, RetDec, IDA Pro, Binary Ninja, binwalk v3, unblob, qemu-img, dive:
  //        detected via `which` or user-settings — not auto-downloaded (size,
  //        license, or no Win prebuilt).
};

/** Helper: a JAR is a single file usable on every platform. */
function jarEverywhere(
  url: string,
  sha256: string,
  executable: string,
): ToolManifest[string]['downloads'] {
  const dl = { url, sha256, archive: 'none' as const, executable };
  return {
    'win32-x64': dl,
    'darwin-x64': dl,
    'darwin-arm64': dl,
    'linux-x64': dl,
    'linux-arm64': dl,
  };
}

/** Helper: a single ZIP that contains a platform-specific executable. */
function zipEverywhere(
  url: string,
  sha256: string,
  executable: string,
): ToolManifest[string]['downloads'] {
  const dl = { url, sha256, archive: 'zip' as const, executable };
  return {
    'win32-x64': dl,
    'darwin-x64': dl,
    'darwin-arm64': dl,
    'linux-x64': dl,
    'linux-arm64': dl,
  };
}
