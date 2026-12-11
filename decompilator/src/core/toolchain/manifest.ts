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

/** The same file for every platform (a JAR). */
function everywhere(dl: ToolDownload): Partial<Record<Platform, ToolDownload>> {
  return { 'win32-x64': dl, 'darwin-x64': dl, 'darwin-arm64': dl, 'linux-x64': dl, 'linux-arm64': dl };
}

const TEMURIN_JRE = `${GH}/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2`;
const TEMURIN_JDK = `${GH}/adoptium/temurin25-binaries/releases/download/jdk-25.0.5.1%2B2`;
const WABT = `${GH}/WebAssembly/wabt/releases/download/1.0.41`;
const NUGET = 'https://api.nuget.org/v3-flatcontainer';
const DOTNET = 'https://builds.dotnet.microsoft.com/dotnet/Runtime/10.0.16';
const HEIMDALL = `${GH}/Jon-Becker/heimdall-rs/releases/download/0.9.3`;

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
  // repository's CI (.github/workflows/bytecode.yml, job helper-luajit-decompiler) from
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

  // heimdall publishes single binaries for Linux and macOS, none for Windows.
  // Hashes: GitHub digests of the 0.9.3 release assets (tag commit 13ae7cb0).
  heimdall: {
    id: 'heimdall',
    name: 'heimdall',
    version: '0.9.3',
    purpose: 'Decompiles Ethereum (EVM) bytecode',
    homepage: 'https://github.com/Jon-Becker/heimdall-rs',
    license: 'MIT',
    downloads: {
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
};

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
