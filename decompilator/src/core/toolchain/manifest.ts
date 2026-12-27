import type { Platform, ToolDownload, ToolManifest } from './types.js';

/**
 * Every tool Decompilator may download, pinned by URL, SHA-256 and size.
 *
 * Where each hash comes from is written next to it. Checked on 2026-12-11:
 * - "GitHub digest": the `digest` field GitHub reports for the release asset
 *   (`gh api repos/<owner>/<repo>/releases/tags/<tag>`); for Temurin and wabt it was
 *   also compared with the vendor's own `.sha256.txt` / `.sha256` file next to it.
 * - "self-hashed": the file was downloaded and hashed, because the vendor publishes no
 *   SHA-256; the vendor checksum that does exist (Maven SHA-1, NuGet SHA-512, Microsoft
 *   SHA-512) was checked first.
 *
 * The toolchain manager refuses a download whose size or SHA-256 differs. There is no
 * way to turn checking off. Changing a pin changes the CI cache key (the integration
 * job hashes this file), so new pins are always downloaded and checked in CI.
 */

const GH = 'https://github.com';

/** The same file for every platform (a JAR, or Ghidra). */
function everywhere(dl: ToolDownload): Partial<Record<Platform, ToolDownload>> {
  return { 'win32-x64': dl, 'darwin-x64': dl, 'darwin-arm64': dl, 'linux-x64': dl, 'linux-arm64': dl };
}

const TEMURIN_JRE = `${GH}/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2`;
const TEMURIN_JDK = `${GH}/adoptium/temurin25-binaries/releases/download/jdk-25.0.5.1%2B2`;
const WABT = `${GH}/WebAssembly/wabt/releases/download/1.0.41`;
const NUGET = 'https://api.nuget.org/v3-flatcontainer';
const DOTNET = 'https://builds.dotnet.microsoft.com/dotnet/Runtime/10.0.16';
const SEVEN_ZIP = `${GH}/ip7z/7zip/releases/download/26.06`;
const UPX = `${GH}/upx/upx/releases/download/v5.3.1`;
const PYCDC = `${GH}/r-spring/decompilator/releases/download/tools-pycdc-b4289760`;
const CPP2IL = `${GH}/SamboyCoding/Cpp2IL/releases/download/2022.1.0-pre-release.21`;
const HEIMDALL = `${GH}/Jon-Becker/heimdall-rs/releases/download/0.9.3`;
const DECOMPILATOR_RS = `${GH}/r-spring/utilities/releases/download/decompilator-rs-v0.1.0`;

export const MANIFEST: ToolManifest = {
  // ───────────────────────────── Java runtimes ─────────────────────────────

  // Used by JADX, Vineflower and CFR when no Java 17+ is installed.
  // Hashes: GitHub digest, equal to Adoptium's .sha256.txt files.
  'temurin-jre': {
    id: 'temurin-jre',
    name: 'Java runtime (Eclipse Temurin JRE)',
    version: '21.0.13.1+2',
    purpose: 'Runs JADX, Vineflower and CFR when no Java 17 or newer is installed',
    homepage: 'https://adoptium.net',
    license: 'GPL-2.0-only WITH Classpath-exception-2.0',
    downloads: {
      'win32-x64': {
        url: `${TEMURIN_JRE}/OpenJDK21U-jre_x64_windows_hotspot_21.0.13.1_2.zip`,
        sha256: 'e15ee1e54a5a3b38027a09cedfa87bc3348d7dd3ce50866dd3d9671d7fffc6c1',
        size: 49_108_427,
        archive: 'zip',
        strip: 1,
        entry: 'bin/java.exe',
      },
      'linux-x64': {
        url: `${TEMURIN_JRE}/OpenJDK21U-jre_x64_linux_hotspot_21.0.13.1_2.tar.gz`,
        sha256: '18f44fab9065217f3ba61d0eef8a7b5f3c3713aa7293001b0d4ac10ede3850f0',
        size: 52_190_567,
        archive: 'tar.gz',
        strip: 1,
        entry: 'bin/java',
      },
      'linux-arm64': {
        url: `${TEMURIN_JRE}/OpenJDK21U-jre_aarch64_linux_hotspot_21.0.13.1_2.tar.gz`,
        sha256: '52bc58323d9266538a6361a3cf8365fc1186dd9510d7f33f623681c4aabb7e72',
        size: 51_283_573,
        archive: 'tar.gz',
        strip: 1,
        entry: 'bin/java',
      },
      'darwin-x64': {
        url: `${TEMURIN_JRE}/OpenJDK21U-jre_x64_mac_hotspot_21.0.13.1_2.tar.gz`,
        sha256: '10cee6ba4cd83fd4613a3f0bb3ef9dddd68c68d5f3ccfcc7e456707c9e1eafe0',
        size: 41_907_486,
        archive: 'tar.gz',
        strip: 1,
        entry: 'Contents/Home/bin/java',
      },
      'darwin-arm64': {
        url: `${TEMURIN_JRE}/OpenJDK21U-jre_aarch64_mac_hotspot_21.0.13.1_2.tar.gz`,
        sha256: '848feb1906c7de79de4f8391636042193fbd46eff86e26299506c4656f62c260',
        size: 47_946_379,
        archive: 'tar.gz',
        strip: 1,
        entry: 'Contents/Home/bin/java',
      },
    },
  },

  // Ghidra compiles its scripts, so it needs a JDK, and Ghidra 12.2 needs Java 25.
  // Downloaded only for Ghidra, and only when no suitable JDK is installed.
  // Hashes: GitHub digest, equal to Adoptium's .sha256.txt files.
  'temurin-jdk': {
    id: 'temurin-jdk',
    name: 'Java development kit for Ghidra (Eclipse Temurin JDK)',
    version: '25.0.5.1+2',
    purpose: 'Runs Ghidra when no suitable JDK is installed',
    homepage: 'https://adoptium.net',
    license: 'GPL-2.0-only WITH Classpath-exception-2.0',
    downloads: {
      'win32-x64': {
        url: `${TEMURIN_JDK}/OpenJDK25U-jdk_x64_windows_hotspot_25.0.5.1_2.zip`,
        sha256: '849d380ab0a64d9098e7d3a2de28beb73841c3b255c8284f019ccd8748c5eb5b',
        size: 141_295_462,
        archive: 'zip',
        strip: 1,
        entry: 'bin/java.exe',
      },
      'linux-x64': {
        url: `${TEMURIN_JDK}/OpenJDK25U-jdk_x64_linux_hotspot_25.0.5.1_2.tar.gz`,
        sha256: '760f91b22c3efc9bd1b64ff950598231be82928cc807e30691a0e7a2995a62c0',
        size: 141_362_230,
        archive: 'tar.gz',
        strip: 1,
        entry: 'bin/java',
      },
      'linux-arm64': {
        url: `${TEMURIN_JDK}/OpenJDK25U-jdk_aarch64_linux_hotspot_25.0.5.1_2.tar.gz`,
        sha256: 'c37879e0d08eeb1baa69fcbb7758cd455b7b1c0ceab1e2a136ccb1713c530984',
        size: 140_197_557,
        archive: 'tar.gz',
        strip: 1,
        entry: 'bin/java',
      },
      'darwin-x64': {
        url: `${TEMURIN_JDK}/OpenJDK25U-jdk_x64_mac_hotspot_25.0.5.1_2.tar.gz`,
        sha256: 'b4b96fb7b9babd1b4faab1238e1835d0d7dd77b0690d220643c749a9ac00db36',
        size: 120_339_006,
        archive: 'tar.gz',
        strip: 1,
        entry: 'Contents/Home/bin/java',
      },
      'darwin-arm64': {
        url: `${TEMURIN_JDK}/OpenJDK25U-jdk_aarch64_mac_hotspot_25.0.5.1_2.tar.gz`,
        sha256: '248353ea41be39d5d2c1c67c7ce0ae4d1668966aacd0c5308464bc1be42f677b',
        size: 136_452_381,
        archive: 'tar.gz',
        strip: 1,
        entry: 'Contents/Home/bin/java',
      },
    },
  },

  // ───────────────────────────── Java and Android decompilers ─────────────────────────────

  // Hash: GitHub digest.
  jadx: {
    id: 'jadx',
    name: 'JADX',
    version: '1.5.7',
    purpose: 'Decompiles Android apps (APK, AAB, DEX) with their resources, and Java',
    homepage: 'https://github.com/skylot/jadx',
    license: 'Apache-2.0',
    downloads: everywhere({
      url: `${GH}/skylot/jadx/releases/download/v1.5.7/jadx-1.5.7.zip`,
      sha256: '1755e4242ade71a077438723689f404079592ec7764a3a0572f98fef94ebcbf3',
      size: 74_766_896,
      archive: 'zip',
      entry: 'lib/jadx-1.5.7-all.jar',
    }),
  },

  // Hash: GitHub digest.
  vineflower: {
    id: 'vineflower',
    name: 'Vineflower',
    version: '1.12.0',
    purpose: 'Decompiles Java class files and JARs',
    homepage: 'https://github.com/Vineflower/vineflower',
    license: 'Apache-2.0',
    downloads: everywhere({
      url: `${GH}/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar`,
      sha256: '1dfcfe974395734fa467ce620661c7623d05ba83670de0529b1fbd63ff548b9d',
      size: 1_633_863,
      archive: 'none',
      entry: 'vineflower-1.12.0.jar',
    }),
  },

  // Hash: self-hashed (the 2021 release has no GitHub digest); its SHA-1
  // 48ef4892cfe8feffddbbd0ff077735140557db74 equals Maven Central's org.benf:cfr:0.152 .sha1.
  cfr: {
    id: 'cfr',
    name: 'CFR',
    version: '0.152',
    purpose: 'Decompiles Java class files and JARs (fallback)',
    homepage: 'https://github.com/leibnitz27/cfr',
    license: 'MIT',
    downloads: everywhere({
      url: `${GH}/leibnitz27/cfr/releases/download/0.152/cfr-0.152.jar`,
      sha256: 'f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2',
      size: 2_162_315,
      archive: 'none',
      entry: 'cfr-0.152.jar',
    }),
  },

  // ───────────────────────────── .NET ─────────────────────────────

  // ilspycmd from nuget.org. Windows x64 and Linux x64 get the Native AOT build, which
  // needs no .NET runtime; other platforms get the framework-dependent build, which
  // runs on .NET 10 (an installed one, or `dotnet-runtime` below).
  // Hashes: self-hashed; each package's SHA-512 matched nuget.org's catalog packageHash.
  ilspycmd: {
    id: 'ilspycmd',
    name: 'ILSpy command line (ilspycmd)',
    version: '11.2.0.10050',
    purpose: 'Decompiles .NET assemblies to C# projects',
    homepage: 'https://github.com/icsharpcode/ILSpy',
    license: 'MIT',
    downloads: {
      'win32-x64': {
        url: `${NUGET}/ilspycmd.win-x64/11.2.0.10050/ilspycmd.win-x64.11.2.0.10050.nupkg`,
        sha256: 'b67478eb22fedff149c37e7dd4512d716c5e1dbe7425a591ae8cf8eb773da158',
        size: 9_134_969,
        archive: 'zip',
        only: 'tools/any/win-x64/',
        entry: 'ilspycmd.exe',
      },
      'linux-x64': {
        url: `${NUGET}/ilspycmd.linux-x64/11.2.0.10050/ilspycmd.linux-x64.11.2.0.10050.nupkg`,
        sha256: '5be3af86839e93075d103e5b4fec73a637b8d70e49c97eaf043ebe55b7c7800d',
        size: 10_064_057,
        archive: 'zip',
        only: 'tools/any/linux-x64/',
        entry: 'ilspycmd',
      },
      ...anyIlspy(['darwin-x64', 'darwin-arm64', 'linux-arm64']),
    },
  },

  // Only for the framework-dependent ilspycmd, and only when no .NET 10 or newer is installed.
  // Hashes: self-hashed; each file's SHA-512 matched Microsoft's releases.json for 10.0.16.
  'dotnet-runtime': {
    id: 'dotnet-runtime',
    name: '.NET runtime',
    version: '10.0.16',
    purpose: 'Runs ilspycmd on macOS and Linux ARM64 when no .NET 10 or newer is installed',
    homepage: 'https://dotnet.microsoft.com',
    license: 'MIT',
    downloads: {
      'darwin-x64': {
        url: `${DOTNET}/dotnet-runtime-10.0.16-osx-x64.tar.gz`,
        sha256: 'd8ff8ec4cf6d5b55f30a144e24b6127a0fcf14ba1a0f88eeee29a6c1fe1288d2',
        size: 35_621_411,
        archive: 'tar.gz',
        entry: 'dotnet',
      },
      'darwin-arm64': {
        url: `${DOTNET}/dotnet-runtime-10.0.16-osx-arm64.tar.gz`,
        sha256: 'fa832935df78a4fc7888645bc7adf7fa6ec402acb94b3b032e32d74904409b52',
        size: 33_268_190,
        archive: 'tar.gz',
        entry: 'dotnet',
      },
      'linux-arm64': {
        url: `${DOTNET}/dotnet-runtime-10.0.16-linux-arm64.tar.gz`,
        sha256: '219cce608c7d8d1c80190c6417a7ebb92cd8889fab6c709bab765707fc8c580a',
        size: 34_444_621,
        archive: 'tar.gz',
        entry: 'dotnet',
      },
    },
  },

  // ───────────────────────────── Native code ─────────────────────────────

  // Ghidra: about 570 MB, so it is downloaded only after a prompt that names its size,
  // even when toolchain.autoDownload is on, or from Manage Tools. The release carries
  // the native decompiler and demangler for Windows x64 and Linux x64 only; on macOS
  // and Linux ARM64 Decompilator builds both once from the C/C++ sources inside the
  // release, with the system's compiler (src/core/native/ghidraNatives.ts).
  // Hash: GitHub digest of the release asset, equal to the SHA-256 in the release notes.
  ghidra: {
    id: 'ghidra',
    name: 'Ghidra',
    version: '12.2',
    purpose: 'Decompiles native programs (EXE, DLL, ELF, Mach-O) to C',
    homepage: 'https://github.com/NationalSecurityAgency/ghidra',
    license: 'Apache-2.0',
    javaMin: 25,
    downloads: everywhere({
      url: `${GH}/NationalSecurityAgency/ghidra/releases/download/Ghidra_12.2_build/ghidra_12.2_PUBLIC_20261016.zip`,
      sha256: '2c2cd776db3c1f6a097ba418922378ac3649cadd5e844a6f5f088ae628a7be67',
      size: 569_712_708,
      archive: 'zip',
      strip: 1,
      entry: 'Ghidra/application.properties',
      executables: [
        'Ghidra/Features/Decompiler/os/linux_x86_64/decompile',
        'Ghidra/Features/Decompiler/os/linux_x86_64/sleigh',
        'GPL/DemanglerGnu/os/linux_x86_64/demangler_gnu_v2_41',
        'GPL/DemanglerGnu/os/linux_x86_64/demangler_gnu_v2_24',
        'Ghidra/Features/FileFormats/os/linux_x86_64/lzfse',
        'support/analyzeHeadless',
        'ghidraRun',
      ],
    }),
  },

  // ───────────────────────────── WebAssembly ─────────────────────────────

  // 1.0.41 is the last release with wasm-decompile: 1.0.42 removed it (WebAssembly/wabt#2769).
  // No macOS x64 build is published. Hashes: GitHub digest, equal to the .sha256 files.
  wabt: {
    id: 'wabt',
    name: 'WABT (WebAssembly Binary Toolkit)',
    version: '1.0.41',
    purpose: 'Turns WebAssembly into readable pseudo-code (wasm-decompile) and text format (wasm2wat)',
    homepage: 'https://github.com/WebAssembly/wabt',
    license: 'Apache-2.0',
    downloads: {
      'win32-x64': {
        url: `${WABT}/wabt-1.0.41-windows-x64.tar.gz`,
        sha256: '37285ec7244384ffd382841f93fd23335aae846c92016a132d765c60f27a2f31',
        size: 5_410_214,
        archive: 'tar.gz',
        strip: 1,
        entry: 'bin/wasm-decompile.exe',
      },
      'linux-x64': {
        url: `${WABT}/wabt-1.0.41-linux-x64.tar.gz`,
        sha256: '83f8122e924745fcd70636e3594bc01c4c47f2d4c8f3c63b5d70d3f83a482677',
        size: 5_076_269,
        archive: 'tar.gz',
        strip: 1,
        entry: 'bin/wasm-decompile',
        executables: ['bin/wasm2wat', 'bin/wat2wasm'],
      },
      'linux-arm64': {
        url: `${WABT}/wabt-1.0.41-linux-arm64.tar.gz`,
        sha256: '5e35416ee8725dc7cc0572e4392a8117cbf008b0e34c0db65c75506b0299cdbf',
        size: 5_133_857,
        archive: 'tar.gz',
        strip: 1,
        entry: 'bin/wasm-decompile',
        executables: ['bin/wasm2wat', 'bin/wat2wasm'],
      },
      'darwin-arm64': {
        url: `${WABT}/wabt-1.0.41-macos-arm64.tar.gz`,
        sha256: 'e5269d6bbe05dfeb179e4f21111b3a641d6ccaa38b0b21d472ae5c65f8c4ff5d',
        size: 3_871_425,
        archive: 'tar.gz',
        strip: 1,
        entry: 'bin/wasm-decompile',
        executables: ['bin/wasm2wat', 'bin/wat2wasm'],
      },
    },
  },

  // ───────────────────────────── Archives, installers and packers ─────────────────────────────

  // 7-Zip's reduced console program (7z format only). On Windows it unpacks the official
  // 7-Zip installer, which is itself a 7z archive, so 7-Zip is used without being installed.
  // Hash: GitHub digest.
  '7zr': {
    id: '7zr',
    name: '7-Zip (7zr, for unpacking 7-Zip itself)',
    version: '26.06',
    purpose: 'Unpacks the official 7-Zip download on Windows',
    homepage: 'https://www.7-zip.org',
    license: 'LGPL-2.1-or-later',
    downloads: {
      'win32-x64': {
        url: `${SEVEN_ZIP}/7zr.exe`,
        sha256: 'e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc',
        size: 600_064,
        archive: 'none',
        entry: '7zr.exe',
      },
    },
  },

  // The general extractor: installers (NSIS, MSI, CAB), disk images, RAR, 7z, tar and the
  // compressors. Always run as its own process, never linked. The unRAR code inside it may
  // be used to unpack RAR files but not to recreate the RAR compression algorithm.
  // Hashes: GitHub digest.
  '7zip': {
    id: '7zip',
    name: '7-Zip',
    version: '26.06',
    purpose: 'Unpacks installers (NSIS, MSI), disk images, RAR, 7z, CAB, tar and compressed files',
    homepage: 'https://www.7-zip.org',
    license: 'LGPL-2.1-or-later AND BSD-3-Clause AND LicenseRef-unRAR-restriction',
    downloads: {
      'win32-x64': {
        url: `${SEVEN_ZIP}/7z2606-x64.exe`,
        sha256: '9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec',
        size: 1_659_704,
        archive: '7z',
        extractWith: '7zr',
        entry: '7z.exe',
      },
      'linux-x64': {
        url: `${SEVEN_ZIP}/7z2606-linux-x64.tar.xz`,
        sha256: '2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e',
        size: 1_575_552,
        archive: 'tar.xz',
        entry: '7zzs',
      },
      'linux-arm64': {
        url: `${SEVEN_ZIP}/7z2606-linux-arm64.tar.xz`,
        sha256: 'edcc408aacce77da5223728f2eceb5e9f6dc713b8a9df934ad21e2a7f7560627',
        size: 1_326_668,
        archive: 'tar.xz',
        entry: '7zzs',
      },
      'darwin-arm64': {
        url: `${SEVEN_ZIP}/7z2606-mac.tar.xz`,
        sha256: 'b6f17920b4240940461dac8ef4009891881ac44d2a5ead625ede2ec8472185dd',
        size: 965_712,
        archive: 'tar.xz',
        entry: '7zz',
      },
      'darwin-x64': {
        url: `${SEVEN_ZIP}/7z2606-mac-x64.tar.xz`,
        sha256: '3af68b124052da7fc2a246c96b0bea6a68bfee389baa788f4cead1a133445586',
        size: 1_025_228,
        archive: 'tar.xz',
        entry: '7zz',
      },
    },
  },

  // Unpacks executables packed with UPX (`upx -d`), so the real program can be decompiled.
  // Run as its own process. UPX publishes no macOS build; there UPX is found on PATH
  // (`brew install upx`) or through its setting. Hashes: GitHub digest.
  upx: {
    id: 'upx',
    name: 'UPX',
    version: '5.3.1',
    purpose: 'Unpacks executables compressed with UPX',
    homepage: 'https://upx.github.io',
    license: 'GPL-2.0-or-later WITH LicenseRef-UPX-exception',
    downloads: {
      'win32-x64': {
        url: `${UPX}/upx-5.3.1-win64.zip`,
        sha256: '9ff51d1646153b33e8c595b02a4f042fe76be6e7f0abcb752918373ac1f9af04',
        size: 692_987,
        archive: 'zip',
        strip: 1,
        entry: 'upx.exe',
      },
      'linux-x64': {
        url: `${UPX}/upx-5.3.1-amd64_linux.tar.xz`,
        sha256: 'a559745c9de96101f77cab4a71c396556181b748fcade73e51cc5a6268dcecad',
        size: 676_336,
        archive: 'tar.xz',
        strip: 1,
        entry: 'upx',
      },
      'linux-arm64': {
        url: `${UPX}/upx-5.3.1-arm64_linux.tar.xz`,
        sha256: 'e227cff8f0458b9754c9fa8747d094237b34be0ad5466d6fc89d7cee542963a8',
        size: 686_316,
        archive: 'tar.xz',
        strip: 1,
        entry: 'upx',
      },
    },
  },

  // Unpacks Inno Setup installers of every version up to 7.1.1, and rebuilds their script.
  // Windows only; the program is GPL and runs as its own process. It does not check the
  // paths an installer names, so InnounpHandler does before it unpacks. Upstream replaces its
  // release files in place, so the same zip is taken from a fixed commit of its repository.
  // Hash: computed, equal to the GitHub digest of innounp-2.zip in release ui_2_2_14.
  innounp: {
    id: 'innounp',
    name: 'innounp',
    version: '2.71.4',
    purpose: 'Unpacks Inno Setup installers (made with Inno Setup up to 7.1.1)',
    homepage: 'https://github.com/jrathlev/InnoUnpacker-Windows-GUI',
    license: 'GPL-2.0',
    downloads: {
      'win32-x64': {
        url: 'https://raw.githubusercontent.com/jrathlev/InnoUnpacker-Windows-GUI/5410e03e6ad409ac982ca9cb2365db815a8b53fb/innounp-2/bin/innounp-2.zip',
        sha256: '078ddb005aa17e669f0b5545980bff92200f7401418174172dca0d75f9e5d8f0',
        size: 621_366,
        archive: 'zip',
        entry: 'innounp.exe',
      },
    },
  },

  // Unpacks Inno Setup installers. 1.9 (2020) is the newest release; it reads installers
  // made with Inno Setup up to 6.1. Newer installers need a newer innoextract built from
  // source, set in its setting. Builds exist only for Windows and Linux x64.
  // Hashes: self-hashed (the 2020 release has no GitHub digest).
  innoextract: {
    id: 'innoextract',
    name: 'innoextract',
    version: '1.9',
    purpose: 'Unpacks Inno Setup installers (made with Inno Setup up to 6.1)',
    homepage: 'https://constexpr.org/innoextract/',
    license: 'Zlib',
    downloads: {
      'win32-x64': {
        url: `${GH}/dscharrer/innoextract/releases/download/1.9/innoextract-1.9-windows.zip`,
        sha256: '6989342c9b026a00a72a38f23b62a8e6a22cc5de69805cf47d68ac2fec993065',
        size: 520_705,
        archive: 'zip',
        entry: 'innoextract.exe',
      },
      'linux-x64': {
        url: `${GH}/dscharrer/innoextract/releases/download/1.9/innoextract-1.9-linux.tar.xz`,
        sha256: '008efe5011476ccc4aae17c3e22038b5a1bc5c7aad2b9d4d869537bf3874d21f',
        size: 890_320,
        archive: 'tar.xz',
        strip: 1,
        entry: 'bin/amd64/innoextract',
      },
    },
  },

  // Unpacks Windows Installer (MSI) packages with their real file and folder names, which
  // it reads from the MSI tables. Windows only (it uses the system's MSI library); elsewhere
  // 7-Zip unpacks MSI files with the internal names. Hash: GitHub digest.
  lessmsi: {
    id: 'lessmsi',
    name: 'lessmsi',
    version: '2.12.10',
    purpose: 'Unpacks Windows Installer (MSI) packages with their real file names',
    homepage: 'https://github.com/activescott/lessmsi',
    license: 'MIT',
    downloads: {
      'win32-x64': {
        url: `${GH}/activescott/lessmsi/releases/download/v2.12.10/lessmsi-v2.12.10.zip`,
        sha256: 'b4848a10ddd66ef34310d1266b69a4cc96b77aba7c35297c490a34ea52b17016',
        size: 742_702,
        archive: 'zip',
        entry: 'lessmsi.exe',
      },
    },
  },

  // ───────────────────────────── Python ─────────────────────────────

  // pycdc and pycdas publish no binaries, so this repository builds them from a pinned
  // upstream commit (.github/workflows/decompilator-tools-pycdc.yml) and attaches them, with the exact
  // source, to the helper pre-release tools-pycdc-b4289760. macOS gets one universal build.
  // Run as their own processes. Hashes: GitHub digest, equal to the release's SHA256SUMS.txt.
  pycdc: {
    id: 'pycdc',
    name: 'pycdc (Decompyle++)',
    version: 'b4289760',
    purpose: 'Turns Python bytecode (.pyc) back into Python source, and disassembles it (pycdas)',
    homepage: 'https://github.com/zrax/pycdc',
    license: 'GPL-3.0-only',
    downloads: {
      'win32-x64': {
        url: `${PYCDC}/pycdc-b4289760-win32-x64.tar.gz`,
        sha256: 'a8335f9e520323b076103d088fd78d59a188baafcb716bae56e0a608ad66c6a9',
        size: 427_184,
        archive: 'tar.gz',
        entry: 'pycdc.exe',
      },
      'linux-x64': {
        url: `${PYCDC}/pycdc-b4289760-linux-x64.tar.gz`,
        sha256: '000ca62361e94cf5e7c352ee825c6516b1d7ccfd94efec6aa1f39e8570878928',
        size: 1_879_674,
        archive: 'tar.gz',
        entry: 'pycdc',
        executables: ['pycdas'],
      },
      'linux-arm64': {
        url: `${PYCDC}/pycdc-b4289760-linux-arm64.tar.gz`,
        sha256: 'a4f7512325068ace73aaadc5638d72daed17dfb0164a5df1e5288f106bdec827',
        size: 1_663_171,
        archive: 'tar.gz',
        entry: 'pycdc',
        executables: ['pycdas'],
      },
      ...pycdcMac(['darwin-x64', 'darwin-arm64']),
    },
  },

  // ───────────────────────────── Unity ─────────────────────────────

  // Reads Unity IL2CPP games (the native binary plus global-metadata.dat) and writes .NET
  // assemblies with every type, field and method signature, each method marked with its
  // address in the binary. Self-contained single-file programs: no .NET runtime needed.
  // Run as its own process. Hashes: GitHub digest.
  cpp2il: {
    id: 'cpp2il',
    name: 'Cpp2IL',
    version: '2022.1.0-pre-release.21',
    purpose: 'Recovers the C# types and method signatures of Unity IL2CPP games',
    homepage: 'https://github.com/SamboyCoding/Cpp2IL',
    license: 'MIT',
    downloads: {
      'win32-x64': {
        url: `${CPP2IL}/Cpp2IL-2022.1.0-pre-release.21-Windows.exe`,
        sha256: '663fb432433b4371fd1ee0ebc321a8fff2a9aac5ac4230c843f9e03ddee4e04c',
        size: 15_137_811,
        archive: 'none',
        entry: 'Cpp2IL.exe',
      },
      'linux-x64': {
        url: `${CPP2IL}/Cpp2IL-2022.1.0-pre-release.21-Linux`,
        sha256: '526998e593c52c029c5a6215c5c6c9f9d963706bfc409fc9ff80a95c4c500349',
        size: 17_257_994,
        archive: 'none',
        entry: 'Cpp2IL',
      },
      'linux-arm64': {
        url: `${CPP2IL}/Cpp2IL-2022.1.0-pre-release.21-Linux-ARM64`,
        sha256: '2d8e76b11f52fd85440ec60abf87d5c3455ea54f5104e0af51da15ba4440871b',
        size: 16_608_573,
        archive: 'none',
        entry: 'Cpp2IL',
      },
      'darwin-x64': {
        url: `${CPP2IL}/Cpp2IL-2022.1.0-pre-release.21-OSX`,
        sha256: '15faab020698512807f792aef32a89fe529d41d2cc03955dd3516f0519fe8f72',
        size: 16_522_622,
        archive: 'none',
        entry: 'Cpp2IL',
      },
      'darwin-arm64': {
        url: `${CPP2IL}/Cpp2IL-2022.1.0-pre-release.21-OSX-ARM64`,
        sha256: '6670ddb93f28d4e7f329251d2597d2abbc6ba23e46382f7ca7b5e437ec93606a',
        size: 15_719_263,
        archive: 'none',
        entry: 'Cpp2IL',
      },
    },
  },

  // ───────────────────────────── Bytecode: Lua, LuaJIT, Flash, EVM, .NET deobfuscation ─────────────────────────────

  // unluac is published only on SourceForge, as dated JARs (no GitHub releases).
  // Hash: self-hashed; the file's MD5 d899ca3cd4cdf32005dfd638d7d447d3 equals the MD5 in
  // SourceForge's own file feed (https://sourceforge.net/projects/unluac/rss?path=/Unstable).
  unluac: {
    id: 'unluac',
    name: 'unluac',
    version: '2025.12.23',
    purpose: 'Decompiles Lua 5.0 to 5.4 bytecode',
    homepage: 'https://sourceforge.net/projects/unluac/',
    license: 'MIT',
    downloads: everywhere({
      url: 'https://downloads.sourceforge.net/project/unluac/Unstable/unluac_2025_12_23.jar',
      sha256: '98be0fa84ac73ca66dce2842a2e4512226f4c611b6500dc96415571fc5538fcc',
      size: 796_256,
      archive: 'none',
      entry: 'unluac_2025_12_23.jar',
    }),
  },

  // LuaJIT Decompiler v2 is Windows-only (MSVC, Windows API), and its own release assets
  // are replaced in place, so they cannot be pinned. This zip is built in this
  // repository's CI (.github/workflows/decompilator-tools-bytecode.yml) from
  // upstream commit 6a8a0cec48fdf175dddaca5d3fbfe3aa59b5550a, with the one-line change
  // described there, and holds the program, its MIT licence and BUILD.txt.
  // Hash: GitHub digest of the helper pre-release asset.
  'luajit-decompiler-v2': {
    id: 'luajit-decompiler-v2',
    name: 'LuaJIT Decompiler v2',
    version: '6a8a0ce',
    purpose: 'Decompiles LuaJIT bytecode (Windows only)',
    homepage: 'https://github.com/marsinator358/luajit-decompiler-v2',
    license: 'MIT',
    downloads: {
      'win32-x64': {
        url: `${GH}/r-spring/decompilator/releases/download/tools-luajit-decompiler-v2-6a8a0ce/luajit-decompiler-v2-6a8a0ce-win-x64.zip`,
        sha256: 'c1e8ba0de1a549bb64455a2b7070a7e9cf1141712c128c112aa17331698a2768',
        size: 223_345,
        archive: 'zip',
        entry: 'luajit-decompiler-v2.exe',
      },
    },
  },

  // JPEXS FFDec: the official release zip (ffdec.jar at the top, its libraries in lib/).
  // GPL-3: run only as a separate Java process, never bundled.
  // Hash: GitHub digest of the release asset.
  ffdec: {
    id: 'ffdec',
    name: 'JPEXS FFDec',
    version: '26.6.0',
    purpose: 'Decompiles Flash SWF ActionScript 1, 2 and 3',
    homepage: 'https://github.com/jindrapetrik/jpexs-decompiler',
    license: 'GPL-3.0-or-later',
    downloads: everywhere({
      url: `${GH}/jindrapetrik/jpexs-decompiler/releases/download/version26.6.0/ffdec_26.6.0.zip`,
      sha256: '91ca988d223ba111e0c73b70b2c4929e1d042083cae9c5be13bf605c5f5c2615',
      size: 23_557_555,
      archive: 'zip',
      entry: 'ffdec.jar',
    }),
  },

  // de4dot is archived upstream (de4dot/de4dot, no release files); this is the maintained
  // fork's release built for .NET Framework 4.8, which every supported Windows has.
  // GPL-3: run only as a separate program, never bundled. The other builds need .NET 8 on
  // Windows only, so there is none for macOS and Linux.
  // Hash: self-hashed (the release asset predates GitHub's digests and the fork publishes
  // no checksums); tag v3.2.0 is commit 20d588687b991c0acee3864f8de52fd9f72f97c9.
  de4dot: {
    id: 'de4dot',
    name: 'de4dot',
    version: '3.2.0',
    purpose: 'Cleans obfuscated .NET assemblies before ILSpy (Windows only)',
    homepage: 'https://github.com/kant2002/de4dot',
    license: 'GPL-3.0-or-later',
    downloads: {
      'win32-x64': {
        url: `${GH}/kant2002/de4dot/releases/download/v3.2.0/de4dot-net48.zip`,
        sha256: '2267b72aefcf2c3a9f5d1a19e21ad41a0e35f963f8f882ea3a5583f429870d04',
        size: 1_005_102,
        archive: 'zip',
        entry: 'de4dot.exe',
      },
    },
  },
  // heimdall publishes single binaries for Linux and macOS, none for Windows.
  // Hashes: GitHub digests of the 0.9.3 release assets (tag commit 13ae7cb0).
  // Windows: built from that same tag commit in this repository's CI
  // (.github/workflows/decompilator-tools-bytecode.yml, unchanged source, static CRT) and attached to
  // the helper pre-release tools-heimdall-13ae7cb; hash: GitHub digest of that asset.
  heimdall: {
    id: 'heimdall',
    name: 'heimdall',
    version: '0.9.3',
    purpose: 'Decompiles Ethereum (EVM) bytecode',
    homepage: 'https://github.com/Jon-Becker/heimdall-rs',
    license: 'MIT',
    downloads: {
      'win32-x64': {
        url: `${GH}/r-spring/decompilator/releases/download/tools-heimdall-13ae7cb/heimdall-0.9.3-13ae7cb-win-x64.zip`,
        sha256: 'e4450c636ee135cdeb196f231dc24c2d6aedc30b87a7fae2111902079de582a5',
        size: 5_765_615,
        archive: 'zip',
        entry: 'heimdall.exe',
      },
      'linux-x64': {
        url: `${HEIMDALL}/heimdall-linux-amd64`,
        sha256: '8d58c97f56d584d5d0737d0d0895fc8c68b7b8b2b680f2a7842245789f0b4868',
        size: 14_273_536,
        archive: 'none',
        entry: 'heimdall',
      },
      'linux-arm64': {
        url: `${HEIMDALL}/heimdall-linux-arm64`,
        sha256: 'ef1d236e5e194e1722e12552b66303d3172e0c4cc267b096f7bc8a053f168df8',
        size: 13_474_592,
        archive: 'none',
        entry: 'heimdall',
      },
      'darwin-x64': {
        url: `${HEIMDALL}/heimdall-macos-amd64`,
        sha256: '5fd05a7ef935896592a81c99db031e887369897d482c408eb86ccdd53310be53',
        size: 11_773_264,
        archive: 'none',
        entry: 'heimdall',
      },
      'darwin-arm64': {
        url: `${HEIMDALL}/heimdall-macos-arm64`,
        sha256: 'c279e92aa5a2178cb6327861f206eddee5d53209bb19a863915159b844cc0d23',
        size: 11_773_328,
        archive: 'none',
        entry: 'heimdall',
      },
    },
  },

  // Verified Rust static reverse-engineering engine (Decompilator-RS).
  // Hashes: SHA256SUMS from r-spring/utilities release decompilator-rs-v0.1.0.
  'decompilator-rs': {
    id: 'decompilator-rs',
    name: 'Decompilator-RS (Verified Rust engine)',
    version: '0.1.0',
    purpose: 'Verified Rust static analyzers (AI models, binary hardening, Electron fuses, Godot PCK, SQLite, JS graphs, diffing)',
    homepage: 'https://github.com/r-spring/utilities/tree/main/decompilator-rs',
    license: 'MIT',
    downloads: {
      'win32-x64': {
        url: `${DECOMPILATOR_RS}/decompilator-rs-0.1.0-windows-x86_64.zip`,
        sha256: 'a6e7f6119d30be220212fd2afe286d526efe7316177a1b9e99103e4d9cd398fe',
        size: 956_021,
        archive: 'zip',
        strip: 1,
        entry: 'decompilator.exe',
      },
      'linux-x64': {
        url: `${DECOMPILATOR_RS}/decompilator-rs-0.1.0-linux-x86_64.tar.gz`,
        sha256: '2ebef1669722e023330cdb084bd3b205559ba1d0810bcc2330481cade189877d',
        size: 1_003_551,
        archive: 'tar.gz',
        strip: 1,
        entry: 'decompilator',
      },
      'darwin-arm64': {
        url: `${DECOMPILATOR_RS}/decompilator-rs-0.1.0-macos-arm64.tar.gz`,
        sha256: '8eb84e3708c37cfce47ee6b95d7c4f0016b761066d146abb15fdd28c14a5ce6b',
        size: 917_373,
        archive: 'tar.gz',
        strip: 1,
        entry: 'decompilator',
      },
    },
  },
};

/** The one universal macOS build of pycdc (arm64 and x86_64). */
function pycdcMac(platforms: readonly Platform[]): Partial<Record<Platform, ToolDownload>> {
  const dl: ToolDownload = {
    url: `${PYCDC}/pycdc-b4289760-darwin-universal.tar.gz`,
    sha256: 'bc26b044447cefd26e06d06744c4cc0e08249859ccfcbf40ecb55d688f074feb',
    size: 376_084,
    archive: 'tar.gz',
    entry: 'pycdc',
    executables: ['pycdas'],
  };
  return Object.fromEntries(platforms.map((p) => [p, dl]));
}

/** The framework-dependent ilspycmd (one package for every platform it is used on). */
function anyIlspy(platforms: readonly Platform[]): Partial<Record<Platform, ToolDownload>> {
  const dl: ToolDownload = {
    url: `${NUGET}/ilspycmd.any/11.2.0.10050/ilspycmd.any.11.2.0.10050.nupkg`,
    sha256: 'd4015f1c63aa2211c1c692321ecc28f3c241ae586d441f50c5ac50383ad00388',
    size: 3_511_963,
    archive: 'zip',
    only: 'tools/net10.0/any/',
    entry: 'ilspycmd.dll',
  };
  return Object.fromEntries(platforms.map((p) => [p, dl]));
}

/** Tools that need the .NET runtime to run on a platform (the framework-dependent ilspycmd). */
export function ilspyNeedsDotnet(platform: Platform): boolean {
  return MANIFEST['ilspycmd']?.downloads[platform]?.entry.endsWith('.dll') ?? false;
}
