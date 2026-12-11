/**
 * The result tree of a layered run: the file the user picked, what was unpacked from it,
 * what was unpacked from that, and so on down to code. Saved as `layers.json` beside the
 * first layer's result, so opening it again needs no work.
 */

export type LayerStatus =
  /** Decompiled or unpacked in this run. */
  | 'ok'
  /** A saved result was used. */
  | 'cached'
  /** The same file (by SHA-256) appears earlier in the tree; see `linkedTo`. */
  | 'linked'
  | 'failed'
  /** No handler for it could run (tool missing, no download for this platform). */
  | 'unavailable'
  /** The user said no to a download or to running a program. */
  | 'declined'
  /** A limit of the run was reached before this file's turn. */
  | 'limit'
  /** Its handler ran longer than the per-file time limit. */
  | 'timeout'
  | 'cancelled'
  /** "Decompile" stops here; "Decompile Deeply" would look inside. */
  | 'pending';

export interface LayerNode {
  id: number;
  parent: number | null;
  /** Relative to the parent's output folder, "/" separated; the file name for the first layer. */
  path: string;
  name: string;
  sha256: string | null;
  size: number;
  depth: number;
  status: LayerStatus;
  /** Why it failed, was skipped or stopped. */
  reason?: string | undefined;
  format?: { id: string; label: string } | undefined;
  handler?: { id: string; displayName: string } | undefined;
  /** The cache entry with this layer's output. */
  result?: { sha256: string; handlerId: string } | undefined;
  /** The main file of this layer's output, relative to its output folder. */
  primary?: string | null | undefined;
  language?: string | null | undefined;
  warnings: string[];
  /** Milliseconds: detection, and the handler run (0 when cached). */
  timings: { detectMs: number; runMs: number };
  stats?: { files: number; bytes: number } | undefined;
  /** For `linked`: the node that holds the same file. */
  linkedTo?: number | undefined;
  /** The parent's handler named this file as what the parent really holds. */
  main?: boolean | undefined;
  note?: string | undefined;
  /** Its output holds more files worth a look; "Decompile Deeply" opens them. */
  deeper?: boolean | undefined;
  children: number[];
}

export interface SkipCount {
  /** Stable key, e.g. "image". */
  reason: string;
  /** Plain words, e.g. "images". */
  label: string;
  count: number;
  /** A few paths, for the details view. */
  examples: string[];
}

export interface LayerLimits {
  /** Layers below the first one. */
  maxDepth: number;
  /** Bytes all layers together may write. */
  maxTotalBytes: number;
  /** Files all layers together may write. */
  maxTotalFiles: number;
  /** Files decompiled in one run (the tree's size). */
  maxNodes: number;
  /** Files taken from one layer's output; the rest are counted as skipped. */
  maxChildrenPerLayer: number;
  /** Wall-clock time for the whole run. */
  maxWallMs: number;
  /** Time for one file's handler. */
  maxNodeMs: number;
}

export const DEFAULT_LAYER_LIMITS: LayerLimits = {
  maxDepth: 6,
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  maxTotalFiles: 200_000,
  maxNodes: 300,
  maxChildrenPerLayer: 200,
  maxWallMs: 45 * 60 * 1000,
  maxNodeMs: 20 * 60 * 1000,
};

export type LayerMode = 'follow' | 'deep';

export interface LayersRecord {
  schema: 1;
  /** "follow": the first layer plus main files ("Decompile"); "deep": everything worth it ("Decompile Deeply"). */
  mode: LayerMode;
  nodes: LayerNode[];
  /** What was not looked at, and why, over the whole run. */
  skipped: SkipCount[];
  /** Limits that stopped part of the run, in plain words. */
  limits: string[];
  /** The file opened at the end: the most interesting result. */
  open: { node: number; file: string } | null;
  totals: { nodes: number; files: number; bytes: number; ms: number };
  limitsUsed: LayerLimits;
  finishedAt: string;
  extensionVersion: string;
}

/** Statuses that mean a node's output exists. */
export function hasOutput(n: LayerNode): boolean {
  return (n.status === 'ok' || n.status === 'cached') && n.result !== undefined;
}
