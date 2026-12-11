/**
 * Which cross-platform framework an Android or iOS app is built with, from the names of
 * the files in the package alone (React Native, .NET / Xamarin, Unity, Flutter).
 *
 * Paths are compared in a "logical" form so APKs, App Bundles and IPAs share one set of
 * rules: AAB modules ("base/") and their "root/" folder, and the IPA's "Payload/X.app/",
 * are taken off; `actual` maps back to the real entry name.
 */

export type MobileContainer = 'apk' | 'aab' | 'ipa';

export const ANDROID_ABIS = ['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86', 'armeabi'] as const;

export interface ReactNativeInfo {
  /** Entry names of the JavaScript bundles, main one first. */
  bundles: string[];
  /** "hermes" when the Hermes engine ships with the app. */
  engine: 'hermes' | 'jsc' | 'unknown';
}

export interface DotnetInfo {
  /**
   * assemblies: plain or XALZ files in assemblies/; store: assemblies.blob (v1/v2);
   * elf-store: lib/<abi>/libassemblies.<abi>.blob.so or libassembly-store.so;
   * discrete: lib/<abi>/lib_<Name>.dll.so; ios: .dll files in the .app.
   */
  layout: 'assemblies' | 'store' | 'elf-store' | 'discrete' | 'ios';
  /** Entry names to read, best ABI only where it matters. */
  entries: string[];
  manifest?: string | undefined;
  abi?: string | undefined;
}

export interface UnityInfo {
  backend: 'il2cpp' | 'mono';
  /** global-metadata.dat (IL2CPP). */
  metadata?: string | undefined;
  /** libil2cpp.so / UnityFramework, best ABI first. */
  binaries: string[];
  /** Managed/*.dll (Mono). */
  managed: string[];
  /** Files that state the Unity version: globalgamemanagers, data.unity3d, unity default resources. */
  versionFiles: string[];
  abi?: string | undefined;
}

export interface FlutterInfo {
  /** libapp.so per ABI (best first), or App.framework/App. */
  appBinaries: string[];
  /** libflutter.so or Flutter.framework/Flutter, best first. */
  engines: string[];
  /** Debug builds ship Dart kernel instead of machine code. */
  kernelBlob?: string | undefined;
  abi?: string | undefined;
}

export interface MobileFrameworks {
  container: MobileContainer;
  /** IPA: "Payload/Name.app/". */
  appRoot: string;
  appName?: string | undefined;
  abis: string[];
  reactNative?: ReactNativeInfo | undefined;
  dotnet?: DotnetInfo | undefined;
  unity?: UnityInfo | undefined;
  flutter?: FlutterInfo | undefined;
}

export type MobileFormatId = 'react-native-app' | 'xamarin-app' | 'unity-il2cpp-app' | 'unity-mono-app' | 'flutter-app';

/** The format a framework app is reported as, most specific framework first. */
export function primaryFramework(f: MobileFrameworks): MobileFormatId | undefined {
  if (f.unity) return f.unity.backend === 'il2cpp' ? 'unity-il2cpp-app' : 'unity-mono-app';
  if (f.flutter) return 'flutter-app';
  if (f.dotnet) return 'xamarin-app';
  if (f.reactNative) return 'react-native-app';
  return undefined;
}

export function frameworkNames(f: MobileFrameworks): string[] {
  const out: string[] = [];
  if (f.unity) out.push(`Unity (${f.unity.backend === 'il2cpp' ? 'IL2CPP' : 'Mono'})`);
  if (f.flutter) out.push('Flutter');
  if (f.dotnet) out.push(f.container === 'ipa' ? '.NET for iOS / Xamarin.iOS' : '.NET for Android / Xamarin');
  if (f.reactNative) out.push(`React Native${f.reactNative.engine === 'hermes' ? ' (Hermes)' : ''}`);
  return out;
}

const abiRank = (abi: string): number => {
  const i = (ANDROID_ABIS as readonly string[]).indexOf(abi);
  return i < 0 ? ANDROID_ABIS.length : i;
};

/** Logical path -> real entry name (first module wins, "base" before the others). */
function logicalNames(names: readonly string[], container: MobileContainer, appRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  const put = (logical: string, actual: string): void => {
    if (logical && !out.has(logical)) out.set(logical, actual);
  };
  if (container === 'apk') {
    for (const n of names) put(n, n);
  } else if (container === 'aab') {
    const sorted = names.slice().sort((a, b) => Number(!a.startsWith('base/')) - Number(!b.startsWith('base/')));
    for (const n of sorted) {
      const slash = n.indexOf('/');
      if (slash < 0) continue;
      let rest = n.slice(slash + 1);
      if (rest.startsWith('root/')) rest = rest.slice(5);
      put(rest, n);
    }
  } else {
    for (const n of names) if (n.startsWith(appRoot)) put(n.slice(appRoot.length), n);
  }
  return out;
}

/** Recognise the frameworks of an app package from its entry names. */
export function scanFrameworks(names: readonly string[], container: MobileContainer): MobileFrameworks | undefined {
  let appRoot = '';
  let appName: string | undefined;
  if (container === 'ipa') {
    const app = names.map((n) => /^Payload\/([^/]+)\.app\//.exec(n)).find((m) => m);
    if (!app) return undefined;
    appName = app[1];
    appRoot = `Payload/${app[1]}.app/`;
  }
  const logical = logicalNames(names, container, appRoot);
  const keys = [...logical.keys()];
  const has = (p: string): boolean => logical.has(p);
  const actual = (p: string): string => logical.get(p) ?? p;

  const abiSet = new Set<string>();
  for (const k of keys) {
    const m = /^lib\/([^/]+)\/[^/]+\.so$/.exec(k);
    if (m?.[1]) abiSet.add(m[1]);
  }
  const abis = [...abiSet].sort((a, b) => abiRank(a) - abiRank(b) || a.localeCompare(b));
  const libs = (file: string): string[] => abis.filter((a) => has(`lib/${a}/${file}`)).map((a) => actual(`lib/${a}/${file}`));
  const firstAbi = (file: string): string | undefined => abis.find((a) => has(`lib/${a}/${file}`));

  const out: MobileFrameworks = { container, appRoot, appName, abis };

  // Unity: libunity.so (Android) or UnityFramework (iOS), with IL2CPP metadata or Mono assemblies.
  const unityData = container === 'ipa' ? 'Data/' : 'assets/bin/Data/';
  const metadata = `${unityData}Managed/Metadata/global-metadata.dat`;
  const unityBinary = container === 'ipa' ? ['Frameworks/UnityFramework.framework/UnityFramework'].filter(has).map(actual) : libs('libil2cpp.so');
  const isUnity = libs('libunity.so').length > 0 || has('Frameworks/UnityFramework.framework/UnityFramework') || has(metadata) || has(`${unityData}globalgamemanagers`);
  if (isUnity) {
    const managed = keys.filter((k) => k.startsWith(`${unityData}Managed/`) && /^[^/]+\.dll$/i.test(k.slice(unityData.length + 8))).map(actual);
    const versionFiles = [`${unityData}globalgamemanagers`, `${unityData}data.unity3d`, `${unityData}unity default resources`, `${unityData}Resources/unity default resources`]
      .filter(has)
      .map(actual);
    const il2cpp = has(metadata) || unityBinary.length > 0;
    if (il2cpp || managed.length > 0) {
      out.unity = {
        backend: il2cpp ? 'il2cpp' : 'mono',
        metadata: has(metadata) ? actual(metadata) : undefined,
        binaries: unityBinary,
        managed,
        versionFiles,
        abi: firstAbi(il2cpp ? 'libil2cpp.so' : 'libunity.so'),
      };
    }
  }

  // Flutter: libapp.so + libflutter.so, or App.framework + Flutter.framework.
  const appBins = container === 'ipa' ? ['Frameworks/App.framework/App'].filter(has).map(actual) : libs('libapp.so');
  const engines = container === 'ipa' ? ['Frameworks/Flutter.framework/Flutter'].filter(has).map(actual) : libs('libflutter.so');
  const kernel = container === 'ipa' ? 'Frameworks/App.framework/flutter_assets/kernel_blob.bin' : 'assets/flutter_assets/kernel_blob.bin';
  if (engines.length > 0 || (appBins.length > 0 && keys.some((k) => k.includes('flutter_assets/')))) {
    out.flutter = { appBinaries: appBins, engines, kernelBlob: has(kernel) ? actual(kernel) : undefined, abi: firstAbi('libapp.so') ?? firstAbi('libflutter.so') };
  }

  // .NET for Android / Xamarin.Android, .NET for iOS / Xamarin.iOS (not Unity's own Mono).
  if (!out.unity) {
    if (container === 'ipa') {
      const dlls = keys.filter((k) => /^(?:\.xamarin\/[^/]+\/|\.monotouch-(?:32|64)\/)?[^/]+\.(dll|exe)$/i.test(k)).map(actual);
      if (dlls.length > 0) out.dotnet = { layout: 'ios', entries: dlls };
    } else {
      const runtime = abis.some((a) => has(`lib/${a}/libmonodroid.so`) || has(`lib/${a}/libmonosgen-2.0.so`) || has(`lib/${a}/libxamarin-app.so`));
      const elfStores = abis.flatMap((a) => [`lib/${a}/libassemblies.${a}.blob.so`, `lib/${a}/libassembly-store.so`].filter(has));
      const blobs = keys.filter((k) => /^assemblies\/assemblies(\.[\w-]+)?\.blob$/.test(k));
      const plain = keys.filter((k) => /^assemblies\/(?:[\w-]+\/)?[^/]+\.(dll|exe)$/i.test(k));
      const bestAbi = abis.find((a) => elfStores.some((s) => s.startsWith(`lib/${a}/`)));
      const discreteAbi = abis.find((a) => keys.some((k) => k.startsWith(`lib/${a}/lib_`) && k.endsWith('.dll.so')));
      if (elfStores.length > 0 && bestAbi) {
        out.dotnet = { layout: 'elf-store', entries: elfStores.filter((s) => s.startsWith(`lib/${bestAbi}/`)).map(actual), abi: bestAbi };
      } else if (blobs.length > 0) {
        const manifest = has('assemblies/assemblies.manifest') ? actual('assemblies/assemblies.manifest') : undefined;
        out.dotnet = { layout: 'store', entries: pickStoreBlobs(blobs).map(actual), manifest };
      } else if (discreteAbi && runtime) {
        const files = keys.filter((k) => new RegExp(`^lib/${discreteAbi.replace(/[-]/g, '\\-')}/lib[_-][^/]+\\.dll\\.so$`).test(k));
        out.dotnet = { layout: 'discrete', entries: files.map(actual), abi: discreteAbi };
      } else if (plain.length > 0 && (runtime || keys.some((k) => /^assemblies\/Mono\.Android\.dll$/i.test(k)))) {
        out.dotnet = { layout: 'assemblies', entries: pickPlainAssemblies(plain).map(actual) };
      }
    }
  }

  // React Native: a JavaScript bundle plus the React Native runtime (or a Hermes bundle).
  const rnRuntime =
    container === 'ipa'
      ? keys.some((k) => /^Frameworks\/(hermes|hermesvm|React|React-Core|ReactNative)\.framework\//i.test(k))
      : abis.some((a) => ['libreactnativejni.so', 'libreactnative.so', 'libhermes.so', 'libjscexecutor.so', 'libhermes_executor.so', 'libreact_nativemodule_core.so'].some((f) => has(`lib/${a}/${f}`)));
  const bundleRe = container === 'ipa' ? /^[^/]+\.jsbundle$/ : /^assets\/[^/]+\.(?:bundle|jsbundle|hbc)$/;
  const bundles = keys.filter((k) => bundleRe.test(k));
  if (bundles.length > 0 && (rnRuntime || container === 'ipa')) {
    const rank = (k: string): number => (/index\.android\.bundle$|main\.jsbundle$/.test(k) ? 0 : /app\.bundle$/.test(k) ? 1 : 2);
    bundles.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const hermes = container === 'ipa' ? keys.some((k) => /^Frameworks\/(hermes|hermesvm)\.framework\//.test(k)) : abis.some((a) => has(`lib/${a}/libhermes.so`) || has(`lib/${a}/libhermesvm.so`));
    const jsc = container === 'ipa' ? false : abis.some((a) => has(`lib/${a}/libjsc.so`));
    out.reactNative = { bundles: bundles.map(actual), engine: hermes ? 'hermes' : jsc ? 'jsc' : 'unknown' };
  }

  return out.unity || out.flutter || out.dotnet || out.reactNative ? out : undefined;
}

/** One store per app: the shared assemblies.blob plus the best ABI's own blob. */
function pickStoreBlobs(blobs: string[]): string[] {
  const shared = blobs.filter((b) => b === 'assemblies/assemblies.blob');
  const perAbi = blobs.filter((b) => b !== 'assemblies/assemblies.blob');
  const abiOf = (b: string): string => (/assemblies\.([\w-]+)\.blob$/.exec(b)?.[1] ?? '').replace(/_/g, '-');
  perAbi.sort((a, b) => abiRank(abiOf(a)) - abiRank(abiOf(b)));
  return [...shared, ...perAbi.slice(0, 1)];
}

/** assemblies/*.dll plus, for per-ABI folders, the best ABI only. */
function pickPlainAssemblies(plain: string[]): string[] {
  const top = plain.filter((p) => p.split('/').length === 2);
  const sub = plain.filter((p) => p.split('/').length === 3);
  const abiOf = (p: string): string => p.split('/')[1] ?? '';
  const subAbis = [...new Set(sub.map(abiOf))].filter((a) => (ANDROID_ABIS as readonly string[]).includes(a)).sort((a, b) => abiRank(a) - abiRank(b));
  const best = subAbis[0];
  return [...top, ...sub.filter((p) => abiOf(p) === best || !(ANDROID_ABIS as readonly string[]).includes(abiOf(p)))];
}

/** Assemblies of the .NET runtime and the platform bindings: listed, not decompiled. */
export function isFrameworkAssembly(name: string, unity = false): boolean {
  const base = name.slice(name.lastIndexOf('/') + 1);
  if (/^(System|Microsoft|Mono|mscorlib|netstandard|Java\.Interop|Xamarin|_Microsoft|WindowsBase|Newtonsoft\.Json|FSharp\.Core)\b/i.test(base)) return true;
  if (/^(Microsoft\.Maui|Microsoft\.iOS|Microsoft\.MacCatalyst|Microsoft\.Android|Mono\.Android|Xamarin\.iOS|Xamarin\.Mac)\b/i.test(base)) return true;
  if (unity && /^(UnityEngine|Unity\.|UnityEditor|Mono\.|Boo\.|UnityScript|Bee\.|Cinemachine|DOTween|Purchasing\.Common|Firebase|Google\.|Facebook\.|AppsFlyer|GoogleMobileAds|com\.unity|Photon|Newtonsoft|I18N|TextMeshPro|ICSharpCode)/i.test(base)) return true;
  return false;
}

/** App assemblies in the order worth reading: the game's or app's own code first. */
export function rankAssemblies(names: readonly string[], unity = false): string[] {
  const own = names.filter((n) => !isFrameworkAssembly(n, unity) && !/\.resources\.dll$/i.test(n));
  const score = (n: string): number => {
    const base = n.slice(n.lastIndexOf('/') + 1);
    if (/^Assembly-CSharp\.dll$/i.test(base)) return 0;
    if (/^Assembly-CSharp-firstpass\.dll$/i.test(base)) return 1;
    if (/^Assembly-/i.test(base)) return 2;
    return 3;
  };
  return own.slice().sort((a, b) => score(a) - score(b) || a.localeCompare(b));
}
