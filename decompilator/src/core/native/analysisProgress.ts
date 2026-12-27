import type { ProgressReporter } from '../types.js';

/**
 * What Ghidra is doing, in plain words. Ghidra's headless analyser is silent until it is
 * done; DecompilatorBefore.java tells which of its analysers is at work.
 */

const STEPS: Record<string, string> = {
  EntryPointAnalyzer: 'reading the code from the entry points',
  FunctionStartAnalyzer: 'looking for the start of functions',
  FunctionStartPostAnalyzer: 'looking for the start of functions',
  FunctionStartFuncAnalyzer: 'looking for the start of functions',
  FunctionStartDataPostAnalyzer: 'looking for the start of functions',
  FunctionAnalyzer: 'making functions from the calls to them',
  OperandReferenceAnalyzer: 'following references in the code',
  DataOperandReferenceAnalyzer: 'following references in the data',
  ScalarOperandAnalyzer: 'following references in the code',
  ConstantPropagationAnalyzer: 'following constants and addresses',
  X86Analyzer: 'following constants and addresses',
  StackVariableAnalyzer: 'reading local variables and parameters',
  NewFunctionStackAnalyzer: 'reading local variables and parameters',
  DecompilerSwitchAnalyzer: 'decoding switch tables',
  DecompilerFunctionAnalyzer: 'working out parameters',
  DecompilerCallConventionAnalyzer: 'working out calling conventions',
  FindNoReturnFunctionsAnalyzer: 'finding functions that never return',
  NoReturnFunctionAnalyzer: 'finding functions that never return',
  SharedReturnAnalyzer: 'separating functions that share an ending',
  AddressTableAnalyzer: 'reading tables of addresses',
  StringsAnalyzer: 'looking for text',
  FidAnalyzer: 'recognising library functions',
  LibraryHashAnalyzer: 'recognising library functions',
  PdbAnalyzer: 'reading the debug symbols (PDB)',
  PdbUniversalAnalyzer: 'reading the debug symbols (PDB)',
  DWARFAnalyzer: 'reading the debug information (DWARF)',
  MicrosoftDemanglerAnalyzer: 'reading C++ names',
  GnuDemanglerAnalyzer: 'reading C++ names',
  AbstractDemanglerAnalyzer: 'reading C++ names',
  RttiAnalyzer: 'reading C++ class information',
  PEExceptionAnalyzer: 'reading exception tables',
  GccExceptionAnalyzer: 'reading exception tables',
  ApplyDataArchiveAnalyzer: 'adding known library types',
  EmbeddedMediaAnalyzer: 'looking for pictures and sounds',
  WindowsResourceReferenceAnalyzer: 'reading resources',
  GolangSymbolAnalyzer: 'reading Go names',
  GolangStringAnalyzer: 'reading Go text',
  RecoverClassesFromRTTIScript: 'recovering C++ classes',
  DecompilatorAnalysed: 'finding main and the last names',
};

/** "AddressTableAnalyzer" -> "reading tables of addresses"; a class not known here is spelled out. */
export function describeStep(analyser: string): string {
  const known = STEPS[analyser];
  if (known) return known;
  const words = analyser
    .replace(/(Analyzer|Script|Plugin)$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim();
  return words ? `analysing (${words})` : 'analysing';
}

/** "4:05", or "1:02:09" from an hour up. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number): string => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h > 0 ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

const TICK_MS = 2_000;

/** Keeps the shown message up to date while an analysis runs, also between Ghidra's own reports. */
export class AnalysisProgress {
  private readonly startedAt: number;
  private stepAt: number;
  private step = 'loading the program';
  private functions = 0;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly progress: ProgressReporter | undefined,
    private readonly prefix = 'Ghidra: ',
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = this.stepAt = now();
    this.timer = setInterval(() => this.report(), TICK_MS);
    this.timer.unref();
    this.report();
  }

  /** Take a "#DECOMPILATOR-STEP" line. Returns the finished step and its time when a new one began. */
  onStep(analyser: string, functions: number): { finished: string; ms: number } | undefined {
    if (functions > 0) this.functions = functions;
    const step = describeStep(analyser);
    if (step === this.step) return undefined;
    const done = { finished: this.step, ms: this.now() - this.stepAt };
    this.step = step;
    this.stepAt = this.now();
    this.report();
    return done;
  }

  message(): string {
    const now = this.now();
    const all = clock(now - this.startedAt);
    const times = this.stepAt === this.startedAt ? all : `${clock(now - this.stepAt)} in this step, ${all} in all`;
    const found = this.functions > 0 ? `; ${this.functions.toLocaleString('en-US')} functions so far` : '';
    return `${this.prefix}${this.step} (${times}${found})`;
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private report(): void {
    this.progress?.report({ message: this.message() });
  }
}
