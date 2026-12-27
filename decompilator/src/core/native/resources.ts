import * as os from 'node:os';

/**
 * How much of the computer Ghidra may use: more on a large, quiet machine, and never
 * what other programs are already using.
 */

export interface Machine {
  cpus: number;
  totalMem: number;
  freeMem: number;
}

const GB = 2 ** 30;
/** What one decompiler process and its share of Java's memory need. */
const WORKER_BYTES = GB / 2;
/** More decompilers than this only wait for each other: they all read one program database. */
export const MAX_DECOMPILE_WORKERS = 16;

export function thisMachine(): Machine {
  return { cpus: os.availableParallelism(), totalMem: os.totalmem(), freeMem: os.freemem() };
}

/**
 * The heap size Ghidra may grow to: GHIDRA_HEADLESS_MAXMEM or GHIDRA_MAXMEM when set.
 * Else 2 GB on a small machine, 4 GB from 16 GB up, and up to 16 GB when the machine has
 * that much to spare (a quarter of all memory, and half of what is free now).
 */
export function ghidraMaxMemory(env: NodeJS.ProcessEnv, machine: Pick<Machine, 'totalMem' | 'freeMem'> = thisMachine()): string {
  for (const key of ['GHIDRA_HEADLESS_MAXMEM', 'GHIDRA_MAXMEM']) {
    const v = env[key]?.trim();
    if (v && /^\d+[kKmMgG]?$/.test(v)) return v;
  }
  // A "16 GB" machine reports a little less.
  if (machine.totalMem < 15 * GB) return '2G';
  const spare = Math.floor(Math.min(machine.totalMem / 4, machine.freeMem / 2) / GB);
  return `${Math.max(4, Math.min(16, spare))}G`;
}

/** Threads for Java's garbage collector (Ghidra's own launcher always takes 2). */
export function gcThreads(machine: Pick<Machine, 'cpus'> = thisMachine()): number {
  return Math.max(2, Math.min(8, Math.floor(machine.cpus / 4)));
}

/** Decompiler processes to run side by side: two cores and the memory in use stay free. */
export function decompileWorkers(machine: Pick<Machine, 'cpus' | 'freeMem'> = thisMachine()): number {
  const byMemory = Math.floor((machine.freeMem - GB) / WORKER_BYTES);
  return Math.max(1, Math.min(MAX_DECOMPILE_WORKERS, machine.cpus - 2, byMemory));
}
