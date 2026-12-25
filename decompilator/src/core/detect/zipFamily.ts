import type { DetailValue } from '../types.js';

/**
 * Decide what a ZIP archive is from the names inside it. The file extension only
 * breaks ties between equally strong candidates.
 */

export interface ZipKind {
  id: string;
  label: string;
  evidence: string;
  details: Record<string, DetailValue>;
  /** 0..1, how specific the evidence is. */
  strength: number;
}

interface Rule {
  id: string;
  ext: readonly string[];
  test(names: NameIndex): { label: string; evidence: string; details?: Record<string, DetailValue> } | undefined;
  strength: number;
}

class NameIndex {
  readonly set: Set<string>;
  constructor(readonly names: readonly string[]) {
    this.set = new Set(names.map((n) => n.replace(/\\/g, '/')));
  }
  has(name: string): boolean {
    return this.set.has(name);
  }
  find(re: RegExp): string | undefined {
    for (const n of this.set) if (re.test(n)) return n;
    return undefined;
  }
  count(re: RegExp): number {
    let c = 0;
    for (const n of this.set) if (re.test(n)) c++;
    return c;
  }
  anyPrefix(prefix: string): boolean {
    for (const n of this.set) if (n.startsWith(prefix)) return true;
    return false;
  }
}

const RULES: Rule[] = [
  {
    id: 'android-apk',
    ext: ['.apk', '.apks', '.xapk'],
    strength: 0.97,
    test: (n) => {
      const dex = n.count(/^classes\d*\.dex$/);
      if (n.has('AndroidManifest.xml') && (dex > 0 || n.has('resources.arsc'))) {
        return {
          label: 'Android app (APK)',
          evidence: `contains AndroidManifest.xml and ${dex} classes*.dex file(s)`,
          details: { dexFiles: dex, nativeLibraries: n.anyPrefix('lib/') },
        };
      }
      return undefined;
    },
  },
  {
    id: 'android-aab',
    ext: ['.aab'],
    strength: 0.97,
    test: (n) =>
      n.has('BundleConfig.pb') && n.find(/^[^/]+\/manifest\/AndroidManifest\.xml$/)
        ? { label: 'Android App Bundle (AAB)', evidence: 'contains BundleConfig.pb and <module>/manifest/AndroidManifest.xml' }
        : undefined,
  },
  {
    id: 'ipa',
    ext: ['.ipa'],
    strength: 0.97,
    test: (n) => {
      const app = n.find(/^Payload\/[^/]+\.app\//);
      return app
        ? { label: 'iOS app (IPA)', evidence: `contains ${app.split('/').slice(0, 2).join('/')}/` }
        : undefined;
    },
  },
  {
    id: 'msix',
    ext: ['.msix', '.appx', '.msixbundle', '.appxbundle'],
    strength: 0.97,
    test: (n) => {
      if (n.has('AppxMetadata/AppxBundleManifest.xml')) {
        return { label: 'MSIX/APPX bundle', evidence: 'contains AppxMetadata/AppxBundleManifest.xml', details: { bundle: true } };
      }
      if (n.has('AppxManifest.xml') && n.has('AppxBlockMap.xml')) {
        return { label: 'MSIX/APPX package', evidence: 'contains AppxManifest.xml and AppxBlockMap.xml', details: { bundle: false } };
      }
      return undefined;
    },
  },
  {
    id: 'vsix',
    ext: ['.vsix'],
    strength: 0.97,
    test: (n) =>
      n.has('extension.vsixmanifest')
        ? { label: 'VS Code / Visual Studio extension (VSIX)', evidence: 'contains extension.vsixmanifest' }
        : undefined,
  },
  {
    id: 'nuget',
    ext: ['.nupkg', '.snupkg'],
    strength: 0.95,
    test: (n) => {
      const spec = n.find(/^[^/]+\.nuspec$/);
      return spec ? { label: 'NuGet package', evidence: `contains ${spec}` } : undefined;
    },
  },
  {
    id: 'python-wheel',
    ext: ['.whl'],
    strength: 0.95,
    test: (n) => {
      const wheel = n.find(/^[^/]+\.dist-info\/WHEEL$/);
      return wheel ? { label: 'Python wheel', evidence: `contains ${wheel}` } : undefined;
    },
  },
  {
    id: 'python-egg',
    ext: ['.egg'],
    strength: 0.95,
    test: (n) => (n.has('EGG-INFO/PKG-INFO') ? { label: 'Python egg', evidence: 'contains EGG-INFO/PKG-INFO' } : undefined),
  },
  {
    id: 'python-zipapp',
    ext: ['.pyz', '.pyzw'],
    strength: 0.92,
    test: (n) => {
      const main = n.has('__main__.py') ? '__main__.py' : n.has('__main__.pyc') ? '__main__.pyc' : undefined;
      return main ? { label: 'Python zip application', evidence: `contains ${main} at the top level` } : undefined;
    },
  },
  {
    id: 'python-pyc-zip',
    ext: ['.zip'],
    strength: 0.9,
    test: (n) => {
      const pyc = n.count(/\.py[co]$/);
      const files = n.count(/[^/]$/);
      if (pyc === 0 || pyc * 2 < files) return undefined;
      const cxFreeze = n.has('BUILD_CONSTANTS.pyc') || n.has('__startup__.pyc') || n.find(/^[^/]+__main__\.pyc$/);
      const label = cxFreeze ? 'cx_Freeze library (Python bytecode)' : 'ZIP of Python bytecode';
      return { label, evidence: `${pyc} of ${files} files are .pyc`, details: { pycFiles: pyc, ...(cxFreeze ? { builder: 'cx_Freeze' } : {}) } };
    },
  },
  {
    id: 'ooxml',
    ext: ['.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm', '.vsdx'],
    strength: 0.95,
    test: (n) => {
      if (!n.has('[Content_Types].xml')) return undefined;
      const kinds: [string, string][] = [
        ['word/', 'Word document'],
        ['xl/', 'Excel workbook'],
        ['ppt/', 'PowerPoint presentation'],
        ['visio/', 'Visio drawing'],
      ];
      for (const [prefix, kind] of kinds) {
        if (n.anyPrefix(prefix)) {
          return { label: `${kind} (Office Open XML)`, evidence: `contains [Content_Types].xml and ${prefix}`, details: { kind } };
        }
      }
      return undefined;
    },
  },
  {
    id: 'xpi',
    ext: ['.xpi'],
    strength: 0.95,
    test: (n) => {
      if (n.has('install.rdf')) return { label: 'Firefox add-on (XPI, legacy)', evidence: 'contains install.rdf' };
      if (n.has('manifest.json') && (n.has('META-INF/mozilla.rsa') || n.has('META-INF/cose.sig'))) {
        return { label: 'Firefox add-on (XPI)', evidence: 'contains manifest.json and a Mozilla signature' };
      }
      return undefined;
    },
  },
  {
    id: 'java-war',
    ext: ['.war'],
    strength: 0.95,
    test: (n) =>
      n.has('WEB-INF/web.xml') || n.anyPrefix('WEB-INF/classes/')
        ? { label: 'Java web application (WAR)', evidence: 'contains WEB-INF/' }
        : undefined,
  },
  {
    id: 'java-jar',
    ext: ['.jar', '.ear', '.aar'],
    strength: 0.93,
    test: (n) => {
      const classes = n.count(/\.class$/);
      if (classes > 0) {
        return { label: 'Java archive (JAR)', evidence: `contains ${classes} .class file(s)`, details: { classFiles: classes } };
      }
      if (n.has('META-INF/MANIFEST.MF')) {
        return { label: 'Java archive (JAR)', evidence: 'contains META-INF/MANIFEST.MF', details: { classFiles: 0 } };
      }
      return undefined;
    },
  },
  {
    id: 'webextension',
    ext: ['.crx', '.nex', '.zip'],
    strength: 0.9,
    test: (n) =>
      n.has('manifest.json')
        ? { label: 'Browser extension (zipped WebExtension)', evidence: 'contains manifest.json at the top level' }
        : undefined,
  },
];

export function classifyZip(names: readonly string[], extension: string): ZipKind {
  const index = new NameIndex(names);
  const hits: { kind: ZipKind; base: number; extMatch: boolean }[] = [];
  for (const rule of RULES) {
    const r = rule.test(index);
    if (!r) continue;
    const extMatch = rule.ext.includes(extension);
    // A matching extension adds a little confidence but never outranks stronger evidence.
    const strength = Math.min(0.99, Math.round((rule.strength + (extMatch ? 0.02 : 0)) * 100) / 100);
    hits.push({ kind: { id: rule.id, label: r.label, evidence: r.evidence, details: r.details ?? {}, strength }, base: rule.strength, extMatch });
  }
  // Content first; the extension only decides between equally strong evidence.
  hits.sort((a, b) => b.base - a.base || Number(b.extMatch) - Number(a.extMatch));
  const best = hits[0];
  if (best) return best.kind;
  return {
    id: 'zip',
    label: 'ZIP archive',
    evidence: `${names.length} entr${names.length === 1 ? 'y' : 'ies'}, none that marks a more specific format`,
    details: {},
    strength: 0.9,
  };
}

/** All ids `classifyZip` can return. Handlers that unpack any ZIP register for these. */
export const ZIP_FAMILY: readonly string[] = ['zip', ...RULES.map((r) => r.id)];
