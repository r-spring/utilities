import type { Attempt, DetailValue, DetectionReport, FormatMatch } from './types.js';
import type { IdentifyResult } from './dispatcher.js';
import type { ResultRecord } from './cache.js';
import type { LayerNode, LayerStatus, LayersRecord } from './layers.js';
import { formatBytes } from './util/bytes.js';

/** Plain Markdown reports, readable as source and in a preview. Shared with a future CLI. */

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function detailText(v: DetailValue): string {
  if (Array.isArray(v)) return v.length > 0 ? v.join(', ') : '(none)';
  return String(v);
}

const DETAIL_NAMES: Record<string, string> = {
  architecture: 'Architecture',
  architectures: 'Architectures',
  bits: 'Bits',
  subsystem: 'Subsystem',
  sections: 'Sections',
  packer: 'Packer',
  language: 'Language',
  compiler: 'Compiler',
  overlayOffset: 'Appended data at offset',
  overlaySize: 'Appended data size',
  signed: 'Signed',
  platform: 'Platform',
  runtime: 'Runtime',
  version: 'Version',
  pythonVersion: 'Python version',
  javaVersion: 'Java version',
  entries: 'Entries',
  offset: 'Starts at offset',
  appendedTo: 'Appended to',
  readyToRun: 'ReadyToRun (precompiled native code)',
  appName: 'Application',
  files: 'Files in the bundle',
  assemblies: '.NET assemblies in the bundle',
  selfContained: 'Includes the .NET runtime',
  compressed: 'Compressed entries',
  bundleVersion: 'Bundle format version',
};

function formatDetails(m: FormatMatch): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(m.details)) {
    const label = DETAIL_NAMES[key] ?? key;
    const text = key === 'overlaySize' && typeof value === 'number' ? formatBytes(value) : detailText(value);
    lines.push(`- ${label}: ${text}`);
  }
  return lines;
}

export function renderIdentifyReport(result: IdentifyResult): string {
  const { report } = result;
  const out: string[] = [];
  out.push(`# ${report.name}`, '');
  out.push(`Path: \`${report.path}\`  `, `Size: ${formatBytes(report.size)} (${report.size.toLocaleString('en-US')} bytes)`, '');

  if (report.warnings.length > 0) {
    out.push('## Read this first', '');
    for (const w of report.warnings) out.push(`- ${w}`);
    out.push('');
  }

  out.push('## What this file is', '');
  if (report.matches.length === 0) {
    out.push('No known format was recognised. Decompilator reads the file\'s headers, not just its extension, and none matched.', '');
  }
  report.matches.forEach((m, i) => {
    out.push(`### ${i + 1}. ${m.label}`, '');
    out.push(`Format id \`${m.id}\`, confidence ${Math.round(m.confidence * 100)}%. Why: ${m.evidence}.`, '');
    const details = formatDetails(m);
    if (details.length > 0) out.push(...details, '');
  });
  if (report.notes.length > 0) {
    out.push('## Notes', '');
    for (const n of report.notes) out.push(`- ${n}`);
    out.push('');
  }

  out.push('## What Decompilator can do with it', '');
  if (result.candidates.length === 0) {
    out.push('No handler takes the detected format(s) yet.', '');
  } else {
    out.push('Tried in this order by **Decompile**:', '');
    out.push('| Handler | For | Status |', '|---|---|---|');
    for (const c of result.candidates) {
      const a = c.availability;
      const status = a.available
        ? `Ready${a.tool ? `: ${a.tool.name}${a.tool.version ? ` ${a.tool.version}` : ''}` : ''}${
            a.downloads && a.downloads.length > 0
              ? ` (downloads ${a.downloads.map((d) => `${d.name} ${d.version}, ${formatBytes(d.size)} from ${d.host}`).join('; ')} on first use)`
              : ''
          }`
        : `Not available: ${a.reason}`;
      out.push(`| ${cell(c.handler.displayName)} | ${cell(c.format.label)} | ${cell(status)} |`);
    }
    out.push('');
  }
  if (result.unhandled.length > 0) {
    out.push(`No handler yet for: ${result.unhandled.map((m) => m.label).join('; ')}.`, '');
  }
  if (result.others.length > 0) {
    out.push('Other handlers (only with **Decompile With…**, which runs them even when the format does not match):', '');
    for (const c of result.others) {
      out.push(`- ${c.handler.displayName}: ${c.availability.available ? 'ready' : `not available (${c.availability.reason})`}`);
    }
    out.push('');
  }
  return out.join('\n');
}

const OUTCOME_TEXT: Record<Attempt['outcome'], string> = {
  ok: 'Succeeded',
  cached: 'Used the saved result',
  unavailable: 'Not available',
  declined: 'Declined by you',
  skipped: 'Skipped',
  failed: 'Failed',
};

export function renderAttempts(attempts: readonly Attempt[]): string[] {
  if (attempts.length === 0) return [];
  const out = ['| Handler | Result | Details |', '|---|---|---|'];
  for (const a of attempts) {
    const time = a.durationMs !== undefined ? ` (${(a.durationMs / 1000).toFixed(1)} s)` : '';
    out.push(`| ${cell(a.handlerName)} | ${OUTCOME_TEXT[a.outcome]}${time} | ${cell(a.reason ?? '')} |`);
  }
  return out;
}

export function renderRunReport(record: ResultRecord): string {
  const out: string[] = [];
  out.push(`# ${record.source.name}: decompiled with ${record.handler.displayName}`, '');
  out.push(
    `Source: \`${record.source.path}\`  `,
    `Size: ${formatBytes(record.source.size)}  `,
    `SHA-256: \`${record.source.sha256}\`  `,
    `Format: ${record.format.label} (\`${record.format.id}\`)  `,
    `Tool: ${record.tool ? `${record.tool.name}${record.tool.version ? ` ${record.tool.version}` : ''}${record.tool.path ? ` at \`${record.tool.path}\`` : ''}` : 'built in'}  `,
    `Output: ${record.stats.files.toLocaleString('en-US')} file(s), ${formatBytes(record.stats.bytes)}  `,
    `Main file: ${record.primary ? `\`${record.primary}\`` : 'none'}  `,
    `Finished: ${record.timings.finishedAt} (run ${(record.timings.runMs / 1000).toFixed(1)} s)`,
    '',
  );
  if (record.warnings.length > 0) {
    out.push('## Warnings', '');
    for (const w of record.warnings) out.push(`- ${w}`);
    out.push('');
  }
  if (record.native) {
    const { total, decompiled, pending, quick } = record.native;
    const n = (x: number): string => x.toLocaleString('en-US');
    out.push('## Functions', '', `${n(decompiled)} of ${n(total)} functions are decompiled.${pending > 0 ? ' The others are decompiled when you open them, or all at once with "Decompile All Functions".' : ''}`);
    if (quick) out.push('', 'This is a quick look, made with a lighter analysis. The full analysis replaces it when it is finished.');
    out.push('');
  }
  if (record.related) out.push('## Where the program is', '', `${record.related.reason} Path: \`${record.related.path}\``, '');
  out.push('## Handlers tried', '', ...renderAttempts(record.attempts), '');
  return out.join('\n');
}

export function renderFailureReport(name: string, message: string, attempts: readonly Attempt[], report: DetectionReport | undefined): string {
  const out: string[] = [`# ${name}: could not decompile`, '', ...message.split('\n').map((l) => `${l}  `), ''];
  if (report && report.matches.length > 0) {
    out.push('## Detected', '');
    for (const m of report.matches) out.push(`- ${m.label} (\`${m.id}\`, ${Math.round(m.confidence * 100)}%): ${m.evidence}`);
    out.push('');
  }
  if (report && report.warnings.length > 0) {
    out.push('## Read this first', '');
    for (const w of report.warnings) out.push(`- ${w}`);
    out.push('');
  }
  if (attempts.length > 0) out.push('## Handlers tried', '', ...renderAttempts(attempts), '');
  return out.join('\n');
}

const STATUS_WORDS: Record<LayerStatus, string> = {
  ok: 'decompiled',
  cached: 'saved result',
  linked: 'same file as another layer',
  failed: 'failed',
  unavailable: 'not opened',
  declined: 'declined',
  limit: 'stopped by a limit',
  timeout: 'ran out of time',
  cancelled: 'cancelled',
  pending: 'not opened',
};

/** One line describing a layer's outcome, for the tree and reports. */
export function describeLayer(n: LayerNode): string {
  const what = n.handler ? n.handler.displayName : (n.format?.label ?? '');
  return [STATUS_WORDS[n.status], what].filter(Boolean).join(', ');
}

/** The whole tree of a layered run, as Markdown. */
export function renderLayersReport(layers: LayersRecord, root: ResultRecord): string {
  const out: string[] = [renderRunReport(root), '## Layers', ''];
  const walk = (id: number, indent: string): void => {
    const n = layers.nodes[id];
    if (!n) return;
    const format = n.format ? ` (${n.format.label})` : '';
    const reason = n.reason ? `: ${n.reason.split('\n')[0] ?? ''}` : '';
    out.push(`${indent}- \`${n.path}\`${format}: ${describeLayer(n)}${reason}${n.note ? ` (${n.note})` : ''}`);
    for (const c of n.children) walk(c, `${indent}  `);
  };
  walk(0, '');
  out.push('');
  out.push(`Mode: ${layers.mode === 'deep' ? 'Decompile Deeply' : 'Decompile (first layer and main files)'}  `);
  out.push(`Totals: ${layers.totals.nodes} layer(s), ${layers.totals.files.toLocaleString('en-US')} file(s), ${formatBytes(layers.totals.bytes)}, ${(layers.totals.ms / 1000).toFixed(1)} s`, '');
  if (layers.limits.length > 0) {
    out.push('## Limits reached', '');
    for (const l of layers.limits) out.push(`- ${l}`);
    out.push('');
  }
  if (layers.skipped.length > 0) {
    out.push('## Not looked at', '', '| Why | Files | For example |', '|---|---|---|');
    for (const s of layers.skipped) out.push(`| ${cell(s.label)} | ${s.count.toLocaleString('en-US')} | ${cell(s.examples.slice(0, 3).join(', '))} |`);
    out.push('');
  }
  return out.join('\n');
}

/** "3 layers; left alone: 12 images, 4 fonts" */
export function summarizeLayers(layers: LayersRecord): string {
  const done = layers.nodes.filter((n) => n.status === 'ok' || n.status === 'cached').length;
  const failed = layers.nodes.filter((n) => n.status === 'failed' || n.status === 'timeout').length;
  const parts = [`${done} layer${done === 1 ? '' : 's'}`];
  if (failed > 0) parts.push(`${failed} failed`);
  const skipped = layers.skipped.reduce((n, s) => n + s.count, 0);
  if (skipped > 0) parts.push(`${skipped.toLocaleString('en-US')} file(s) left alone`);
  if (layers.limits.length > 0) parts.push('a limit was reached');
  return parts.join('; ');
}
