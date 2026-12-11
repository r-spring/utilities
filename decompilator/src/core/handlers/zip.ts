import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, ChildRequest, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { errorMessage } from '../types.js';
import { extractZip, type ExtractResult } from '../archive/zipExtract.js';
import { decodeAxml, isBinaryXml } from '../archive/axml.js';
import { ZIP_FAMILY } from '../detect/zipFamily.js';
import { budgetLimits, exists, findFirst, languageFor } from './common.js';

/** Unpacks any ZIP-based format in-process, streaming to disk with limits. */
export class ZipExtractHandler implements Handler {
  readonly id = 'zip-extract';
  readonly displayName = 'Unpack archive (built in)';
  readonly formats = ZIP_FAMILY;
  /** Lowest: specialised decompilers go first, this is the fallback that always works. */
  readonly priority = 10;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    ctx.progress.report({ message: 'unpacking…' });
    const result = await extractZip(ctx.input.path, ctx.outDir, {
      limits: budgetLimits(ctx),
      signal: ctx.signal,
      onProgress: (done, total) => ctx.progress.report({ message: `unpacking ${done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} entries` }),
    });
    return finishArchive(ctx, result, ctx.format.id);
  }
}

/** Shared by the ZIP and CRX handlers: decode the APK manifest, pick the file to open first. */
export async function finishArchive(ctx: HandlerContext, result: ExtractResult, formatId: string): Promise<HandlerOutcome> {
  const warnings = [...result.warnings];
  if (result.files === 0) {
    return { ok: false, message: result.skipped > 0 ? `Nothing could be unpacked. ${warnings.slice(0, 3).join(' ')}` : 'The archive is empty.' };
  }
  let primary: string | undefined;

  const manifest = path.join(ctx.outDir, 'AndroidManifest.xml');
  if (await exists(manifest)) {
    const bytes = await fs.readFile(manifest);
    if (isBinaryXml(bytes)) {
      try {
        await fs.writeFile(path.join(ctx.outDir, 'AndroidManifest.decoded.xml'), decodeAxml(bytes), 'utf8');
        primary = 'AndroidManifest.decoded.xml';
      } catch (err) {
        warnings.push(`AndroidManifest.xml could not be decoded: ${errorMessage(err)}`);
      }
    } else {
      primary = 'AndroidManifest.xml';
    }
  }

  primary ??= await pickArchivePrimary(ctx.outDir, formatId, result.written);
  return { ok: true, primary, language: primary ? languageFor(primary) : undefined, warnings, children: archiveChildren(result.written) };
}

/**
 * What a layered run looks at next: everything in the archive; an archive that holds a
 * single file holds nothing else of interest, so that file is its main content.
 */
export function archiveChildren(written: readonly string[]): ChildRequest {
  if (written.length === 1 && written[0]) return { files: [{ path: written[0], main: true, note: 'the only file in the archive' }] };
  return { scan: true };
}

async function pickArchivePrimary(outDir: string, formatId: string, written: readonly string[]): Promise<string | undefined> {
  const has = (rel: string): boolean => written.includes(rel);
  const preferred: Record<string, string[]> = {
    vsix: ['extension/package.json', 'extension.vsixmanifest'],
    webextension: ['manifest.json'],
    xpi: ['manifest.json', 'install.rdf'],
    msix: ['AppxManifest.xml', 'AppxMetadata/AppxBundleManifest.xml'],
    'java-jar': ['META-INF/MANIFEST.MF'],
    'java-war': ['WEB-INF/web.xml', 'META-INF/MANIFEST.MF'],
    ooxml: ['word/document.xml', 'xl/workbook.xml', 'ppt/presentation.xml', '[Content_Types].xml'],
    'android-aab': ['base/manifest/AndroidManifest.xml'],
  };
  for (const rel of preferred[formatId] ?? []) if (has(rel)) return rel;
  if (formatId === 'nuget') return written.find((w) => /^[^/]+\.nuspec$/.test(w));
  if (formatId === 'python-wheel') return written.find((w) => /^[^/]+\.dist-info\/METADATA$/.test(w));
  if (formatId === 'ipa') return written.find((w) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(w));
  // Otherwise: a top-level manifest or readme if there is one.
  for (const rel of ['manifest.json', 'package.json', 'README.md', 'README.txt', 'readme.txt']) if (has(rel)) return rel;
  return findFirst(outDir, (rel) => !rel.includes('/') && /\.(json|xml|txt|md|js|html)$/i.test(rel), 2000);
}
