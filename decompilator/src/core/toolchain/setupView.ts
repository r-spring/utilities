import { formatBytes } from '../util/bytes.js';
import { FACTS, PACKS, RUNTIMES, canInstall, planInstall, quickChoice, type Job, type Jobs, type Pack, type PlanItem, type QuickChoice, type SetupTool } from './setup.js';

/**
 * Everything the "Decompilator Tools" page shows, as plain text and flags. The page
 * (media/tools.js) only draws this and reports clicks, so all of its words and numbers
 * are made, and tested, here.
 */

export type ToolAction = 'own' | 'forgetOwn' | 'show' | 'remove';

export interface ToolView {
  key: string;
  name: string;
  does: string;
  /** "71 MB", "Installed", "Already on this computer"... */
  badge: string;
  look: 'ready' | 'get' | 'none' | 'busy' | 'failed';
  tickable: boolean;
  ticked: boolean;
  /** Details, in order. `link` makes the text a link. */
  facts: { label: string; text: string; link?: string | undefined; code?: boolean | undefined }[];
  actions: { id: ToolAction; label: string }[];
  /** 0 to 100 while it downloads. */
  percent?: number | undefined;
}

export interface PackView {
  id: string;
  title: string;
  files: string;
  gives: string;
  without: string;
  recommended: boolean;
  tick: 'all' | 'some' | 'none';
  tickable: boolean;
  badge: string;
  look: ToolView['look'];
  /** What went wrong, one line per tool. */
  problems: string[];
  /** "3 tools: JADX, Vineflower and CFR". */
  names: string;
  tools: ToolView[];
}

export interface PageView {
  /** The first look at this computer is still going on. */
  checking: boolean;
  /** Why the page opened, when a file waits for a tool. */
  notice: string;
  quick: { id: QuickChoice; label: string; on: boolean; enabled: boolean }[];
  packs: PackView[];
  runtimes: ToolView[];
  /** The bar at the bottom. */
  bar: {
    headline: string;
    lines: string[];
    button: string;
    enabled: boolean;
    busy: boolean;
    percent: number;
  };
  allowRunning: boolean;
  autoDownload: boolean;
  folder: string;
  /** "286 MB in 11 tools", or empty when nothing is downloaded. */
  onDisk: string;
  /** "Decompile app.apk", once what that file waited for is there. */
  resume: string;
}

export interface PageModel {
  /** Undefined while this computer is being looked at for the first time. */
  tools: readonly SetupTool[] | undefined;
  chosen: ReadonlySet<string>;
  /** The install that is going on, or the last one. */
  jobs: Jobs;
  plan: readonly PlanItem[];
  busy: boolean;
  /** Settings with a value: the user's own copies. */
  ownSettings: ReadonlySet<string>;
  allowRunning: boolean;
  autoDownload: boolean;
  folder: string;
  /** A file that needs tools, and whether they are there by now. */
  waitingFile?: { name: string; ready: boolean } | undefined;
}

/** "a", "a and b", "a, b and c". */
export function andList(names: readonly string[]): string {
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
const sum = (items: readonly { size: number }[]): number => items.reduce((n, i) => n + i.size, 0);
/** Bytes from which the space on disk is worth a word. */
const BIG = 100 * 1024 * 1024;
const running = (job: Job | undefined): boolean => job?.state === 'waiting' || job?.state === 'downloading' || job?.state === 'unpacking';

export function pageView(m: PageModel): PageView {
  const tools = m.tools ?? [];
  const byKey = new Map(tools.map((t) => [t.key, t]));
  const plan = m.busy ? m.plan : planInstall(tools, m.chosen);
  const view = (t: SetupTool): ToolView => toolView(t, m, plan);
  const downloaded = tools.filter((t) => t.sizeOnDisk > 0);
  const file = m.waitingFile;
  const forFile = tools.filter((t) => m.chosen.has(t.key) && canInstall(t)).map((t) => t.name);
  return {
    checking: m.tools === undefined,
    notice: file && !file.ready && !m.busy && forFile.length > 0 ? `${file.name} needs a tool that is not here yet. Ticked for it: ${andList(forFile)}. Tick more if you like, then press Install.` : '',
    quick: quickButtons(m, tools),
    packs: PACKS.map((p) => packView(p, p.tools.flatMap((k) => byKey.get(k) ?? []), m, view)).filter((p) => p.tools.length > 0),
    runtimes: RUNTIMES.flatMap((k) => byKey.get(k) ?? []).map(view),
    bar: m.busy ? busyBar(m) : idleBar(m, plan),
    allowRunning: m.allowRunning,
    autoDownload: m.autoDownload,
    folder: m.folder,
    onDisk: downloaded.length > 0 ? `${formatBytes(downloaded.reduce((n, t) => n + t.sizeOnDisk, 0))} in ${count(downloaded.length, 'tool')}` : '',
    resume: file?.ready && !m.busy ? `Decompile ${file.name}` : '',
  };
}

function quickButtons(m: PageModel, tools: readonly SetupTool[]): PageView['quick'] {
  return (['recommended', 'everything', 'nothing'] as const).map((id) => {
    const keys = quickChoice(tools, id);
    const size = sum(planInstall(tools, keys));
    const name = { recommended: 'Recommended', everything: 'Everything', nothing: 'Nothing' }[id];
    return {
      id,
      label: size > 0 ? `${name} (${formatBytes(size)})` : name,
      on: keys.size === m.chosen.size && [...keys].every((k) => m.chosen.has(k)),
      enabled: m.tools !== undefined && !m.busy && (id === 'nothing' || keys.size > 0),
    };
  });
}

function packView(pack: Pack, tools: readonly SetupTool[], m: PageModel, view: (t: SetupTool) => ToolView): PackView {
  const open = tools.filter(canInstall);
  const ticked = open.filter((t) => m.chosen.has(t.key));
  const missing = formatBytes(sum(open.map((t) => ({ size: t.download.size }))));
  const there = (t: SetupTool): boolean => t.state === 'yours' || t.state === 'installed' || (m.busy && m.jobs.get(t.key)?.state === 'done');
  const problems = open.flatMap((t) => {
    const job = m.jobs.get(t.key);
    return job?.state === 'failed' ? [`${t.name}: ${job.error ?? 'it could not be installed.'}`] : [];
  });
  let look: PackView['look'] = open.length > 0 ? 'get' : 'none';
  let badge = open.length > 0 ? missing : 'Not available here';
  if (m.busy && tools.some((t) => running(m.jobs.get(t.key)))) {
    look = 'busy';
    badge = 'Installing…';
  } else if (problems.length > 0) {
    look = 'failed';
    badge = tools.some(there) ? 'Not complete' : 'Not installed';
  } else if (tools.some(there) && tools.every((t) => there(t) || t.state === 'unavailable')) {
    look = 'ready';
    badge = 'Ready';
  }
  return {
    id: pack.id,
    title: pack.title,
    files: pack.files,
    gives: pack.gives,
    without: pack.without,
    recommended: pack.recommended,
    tick: ticked.length === 0 ? 'none' : ticked.length === open.length ? 'all' : 'some',
    tickable: open.length > 0 && !m.busy,
    badge,
    look,
    problems,
    names: `${count(tools.length, 'tool')}: ${andList(tools.map((t) => t.name))}`,
    tools: tools.map(view),
  };
}

function toolView(t: SetupTool, m: PageModel, plan: readonly PlanItem[]): ToolView {
  const job = m.jobs.get(t.key);
  const runtime = RUNTIMES.includes(t.key);
  const along = plan.find((p) => p.key === t.key)?.neededBy ?? [];
  const size = t.download ? formatBytes(t.download.size) : '';

  let badge: string;
  let look: ToolView['look'];
  let percent: number | undefined;
  if (m.busy && running(job)) {
    look = 'busy';
    percent = job?.state === 'downloading' && job.total > 0 ? Math.floor((job.received / job.total) * 100) : job?.state === 'unpacking' ? 100 : 0;
    badge = job?.state === 'downloading' ? `${percent}% of ${size}` : job?.state === 'unpacking' ? 'Checked, unpacking…' : 'Waiting';
  } else if (job?.state === 'failed' && canInstall(t)) {
    look = 'failed';
    badge = 'Not installed';
  } else if (t.state === 'yours') {
    look = 'ready';
    badge = 'Already on this computer';
  } else if (t.state === 'installed' || (m.busy && job?.state === 'done')) {
    look = 'ready';
    badge = 'Installed';
  } else if (t.state === 'outdated') {
    look = 'get';
    badge = `Update, ${size}`;
  } else if (t.state === 'missing') {
    look = runtime && along.length === 0 ? 'none' : 'get';
    badge = runtime ? (along.length > 0 ? `Comes along, ${size}` : 'Not needed') : size;
  } else {
    look = 'none';
    badge = 'Not available here';
  }

  const facts: ToolView['facts'] = [];
  // A pack shows its tools' problems itself; a runtime has no pack.
  if (runtime && job?.state === 'failed' && job.error && canInstall(t)) facts.push({ label: 'Problem', text: job.error });
  if (along.length > 0) facts.push({ label: 'Why', text: `${andList(along)} ${along.length === 1 ? 'needs' : 'need'} it, and there is no suitable copy on this computer.` });
  if (t.state === 'unavailable' && t.reason) facts.push({ label: 'Why not', text: t.reason });
  if (t.path) facts.push({ label: 'In use', text: `${t.version ? `${t.version}, ` : ''}${t.source === 'downloaded' ? 'downloaded by Decompilator' : `found through ${t.source ?? 'this computer'}`}: ${t.path}` });
  facts.push({ label: 'Made by', text: t.madeBy });
  if (t.homepage) facts.push({ label: 'Its page', text: t.homepage, link: t.homepage });
  if (t.download && t.state !== 'yours') {
    facts.push({ label: 'Version', text: `${t.download.version}, ${size}, licence ${t.download.license}` });
    facts.push({ label: 'From', text: t.download.url, link: t.download.url });
    facts.push({ label: 'SHA-256', text: t.download.sha256, code: true });
    if (t.builtHere) facts.push({ label: 'Note', text: 'Its makers publish no ready file for this system, so this one is built from their source code by Decompilator’s own public build on GitHub.' });
  }
  const needs = (t.needs ?? []).flatMap((k) => (m.tools?.some((x) => x.key === k) ? (FACTS[k]?.name ?? []) : []));
  if (needs.length > 0) facts.push({ label: 'Runs with', text: andList(needs) });

  const actions: ToolView['actions'] = [];
  if (!m.busy) {
    if (t.path) actions.push({ id: 'show', label: 'Show in Folder' });
    if (t.setting) actions.push(m.ownSettings.has(t.setting) ? { id: 'forgetOwn', label: 'Stop Using My Own Copy' } : { id: 'own', label: 'Use My Own Copy…' });
    if (t.sizeOnDisk > 0) actions.push({ id: 'remove', label: `Remove (${formatBytes(t.sizeOnDisk)})` });
  }

  return {
    key: t.key,
    name: t.name,
    does: t.does,
    badge,
    look,
    // A runtime is never chosen by hand; only its update is.
    tickable: canInstall(t) && !m.busy && (!runtime || t.state === 'outdated'),
    ticked: m.chosen.has(t.key) && canInstall(t),
    facts,
    actions,
    percent,
  };
}

function busyBar(m: PageModel): PageView['bar'] {
  const total = sum(m.plan);
  let got = 0;
  let done = 0;
  const now: string[] = [];
  for (const p of m.plan) {
    const job = m.jobs.get(p.key);
    if (!job || job.state === 'waiting') continue;
    if (!running(job)) done++;
    else now.push(p.name);
    got += job.state === 'downloading' ? (job.total > 0 ? (job.received / job.total) * p.size : 0) : job.state === 'cancelled' ? 0 : p.size;
  }
  return {
    headline: `Installing: ${done} of ${count(m.plan.length, 'tool')} done, ${formatBytes(got)} of ${formatBytes(total)}`,
    lines: [now.length > 0 ? `Now: ${andList(now)}.` : '', 'You can close this tab; it goes on.'].filter((l) => l !== ''),
    button: 'Cancel',
    enabled: true,
    busy: true,
    percent: total > 0 ? Math.min(100, Math.floor((got / total) * 100)) : 0,
  };
}

function idleBar(m: PageModel, plan: readonly PlanItem[]): PageView['bar'] {
  const result = resultText(m.jobs);
  const off = { button: 'Install', enabled: false, busy: false, percent: 0 };
  if (m.tools === undefined) return { headline: 'Looking at which tools this computer already has…', lines: [], ...off };
  if (plan.length === 0) {
    return result
      ? { headline: result, lines: ['Right-click a file in the Explorer and choose Decompile.'], ...off }
      : { headline: 'Nothing is ticked', lines: ['That is fine: Decompilator asks when a file needs a tool.'], ...off };
  }
  const lines = result ? [result] : [];
  for (const p of plan) {
    if (p.neededBy.length > 0) lines.push(`${p.name} (${formatBytes(p.size)}) comes along: ${andList(p.neededBy)} ${p.neededBy.length === 1 ? 'needs' : 'need'} it.`);
  }
  const size = sum(plan);
  return {
    // Unpacked, the large sets take 1.6 to 2 times their download; one small tool can take 5 times.
    headline: `${formatBytes(size)} to download${size >= BIG ? ', about twice that on disk' : ''}`,
    lines,
    button: `Install ${count(plan.length, 'Tool')}`,
    enabled: true,
    busy: false,
    percent: 0,
  };
}

/** One sentence about a finished install, or an empty string. */
export function resultText(jobs: Jobs): string {
  const states = [...jobs.values()].map((j) => j.state);
  const done = states.filter((s) => s === 'done').length;
  const failed = states.filter((s) => s === 'failed').length;
  if (states.length === 0) return '';
  const ready = done > 0 ? `${count(done, 'tool')} ${done === 1 ? 'is' : 'are'} ready` : '';
  if (failed > 0) return `${ready ? `${ready}, ` : ''}${count(failed, 'tool')} could not be installed.`;
  if (states.includes('cancelled')) return `Cancelled. ${ready ? `${ready}.` : 'Nothing was installed.'}`;
  return `Done: ${ready}.`;
}
