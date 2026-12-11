import * as path from 'node:path';
import type { CacheEntry, ResultCache } from '../cache.js';
import type { Dispatcher } from '../dispatcher.js';
import type { HandlerRegistry } from '../registry.js';
import type { Toolbox } from '../toolchain/toolbox.js';
import { UserError, errorMessage, nullLogger, type Logger, type ProgressReporter } from '../types.js';
import { AiError, isInside, type AccessPolicy } from './access.js';
import { NativeSessions, type NativeProvider } from './native.js';
import { errorOutput, type ToolOutput } from './output.js';
import { findResult, resolveInside, resultKey } from './results.js';
import { validateInput, type JsonSchema, type ToolInput } from './schema.js';

/** Everything the tools need, given by the host (the VS Code extension or the MCP server). */
export interface AiContext {
  dispatcher: Dispatcher;
  registry: HandlerRegistry;
  cache: ResultCache;
  toolbox: Toolbox;
  access: AccessPolicy;
  /** "ask": VS Code asks before a download; "never": the MCP server does not use the network. */
  downloads: 'ask' | 'never';
  /** Function-level native tools appear only when this is set. */
  native?: NativeProvider | undefined;
  logger?: Logger | undefined;
  /** Extra lines for tool_status (the MCP server's folders). */
  setup?: (() => string[]) | undefined;
}

export interface AiCall {
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
  /** The caller's limit for the reply, in tokens, when it says. */
  tokenBudget?: number | undefined;
}

export interface AiToolDefinition {
  /** Base name, e.g. "decompile". VS Code registers it as "decompilator_decompile". */
  name: string;
  title: string;
  /** For the model: what it does, when to use it, what it returns. */
  description: string;
  inputSchema: JsonSchema;
  /**
   * What VS Code asks the user before the call: "file" (a file on disk is read and
   * may be run through tools), "result" (a saved result is read), or "none" (only
   * Decompilator's own lists).
   */
  confirm: 'file' | 'result' | 'none';
  /** Starts external programs (decompilers, Ghidra): needs a trusted workspace. */
  runsPrograms: boolean;
  /** Changes nothing but Decompilator's own cache. */
  readOnly: boolean;
  run(input: ToolInput, svc: AiService, call: AiCall): Promise<ToolOutput>;
}

export class AiService {
  /** Results made or opened in this session that came from files the policy allowed. */
  private readonly granted = new Set<string>();
  readonly native: NativeSessions | undefined;
  readonly logger: Logger;

  constructor(
    readonly ctx: AiContext,
    private readonly tools: (svc: AiService) => AiToolDefinition[],
  ) {
    this.logger = ctx.logger ?? nullLogger;
    this.native = ctx.native ? new NativeSessions(ctx.native, { logger: this.logger }) : undefined;
  }

  definitions(): AiToolDefinition[] {
    return this.tools(this);
  }

  definition(name: string): AiToolDefinition | undefined {
    return this.definitions().find((d) => d.name === name);
  }

  /** Check the arguments, run the tool, and turn every error into a result the model can read. */
  async call(name: string, raw: unknown, call: AiCall = {}): Promise<ToolOutput> {
    const def = this.definition(name);
    if (!def) return errorOutput(`Decompilator has no tool "${name}". Its tools: ${this.definitions().map((d) => d.name).join(', ')}.`);
    const checked = validateInput(def.inputSchema, raw);
    if (!checked.ok) return errorOutput(`${def.name}: ${checked.error}`);
    try {
      return await def.run(checked.value, this, call);
    } catch (err) {
      if (call.signal?.aborted) return errorOutput('Cancelled.');
      if (err instanceof UserError) return errorOutput(err.message);
      this.logger.error(`AI tool ${name} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      return errorOutput(`Decompilator could not complete ${name}: ${errorMessage(err)}`);
    }
  }

  /** Remember results that may be shown in this session. */
  grant(entries: Iterable<{ sha256: string; handlerId: string }>): void {
    for (const e of entries) this.granted.add(resultKey(e));
  }

  /**
   * A result may be shown when it was made in this session, when it was made from a
   * file the policy allows, or when it was made from a file inside such a result (a
   * layer of a layered run, or a file the model decompiled from inside a result).
   */
  async allowed(entry: CacheEntry, depth = 0): Promise<boolean> {
    if (this.granted.has(resultKey(entry))) return true;
    const parent = this.parentOf(entry.record.source.path);
    if (parent) {
      if (depth > 16) return false;
      const p = await this.ctx.cache.get(parent.sha256, parent.handlerId);
      return p ? this.allowed(p, depth + 1) : false;
    }
    return this.ctx.access.allowsSource(entry.record.source.path);
  }

  /** The result whose output folder holds `file`, when `file` is inside the cache. */
  parentOf(file: string): { sha256: string; handlerId: string } | undefined {
    const root = path.resolve(this.ctx.cache.root);
    const abs = path.resolve(file);
    if (!isInside(root, abs)) return undefined;
    const parts = path.relative(root, abs).split(path.sep);
    const [sha, handlerId, output] = parts;
    if (!sha || !handlerId || output !== 'output' || parts.length < 4) return undefined;
    if (!/^[0-9a-f]{64}$/.test(sha) || !/^[a-z0-9][a-z0-9-]*$/.test(handlerId)) return undefined;
    return { sha256: sha, handlerId };
  }

  /** A saved result by id, if this session may show it. */
  async openResult(id: string): Promise<CacheEntry> {
    const entry = await findResult(this.ctx.cache, id);
    if (!(await this.allowed(entry))) {
      throw new AiError(`The result ${JSON.stringify(id)} was made from a file outside what this session may read (${this.ctx.access.describe()}).`);
    }
    this.grant([entry]);
    return entry;
  }

  /**
   * The file a tool works on: `path` (a file on disk, checked by the policy) or
   * `result` + `file` (a file inside a saved result).
   */
  async target(input: ToolInput): Promise<{ abs: string; shown: string; parent?: CacheEntry | undefined }> {
    const p = typeof input['path'] === 'string' ? input['path'] : undefined;
    const result = typeof input['result'] === 'string' ? input['result'] : undefined;
    const file = typeof input['file'] === 'string' ? input['file'] : undefined;
    if (p !== undefined && (result !== undefined || file !== undefined)) {
      throw new AiError('Give either "path" (a file on disk) or "result" and "file" (a file inside a saved result), not both.');
    }
    if (p !== undefined) return { abs: await this.ctx.access.resolveSource(p), shown: p };
    if (result === undefined || file === undefined) {
      throw new AiError('Give "path" (a file on disk), or "result" and "file" (a file inside a saved result).');
    }
    const parent = await this.openResult(result);
    const inside = await resolveInside(parent.outputDir, file);
    if (inside.rel === '') throw new AiError('"file" must name a file inside the result.');
    return { abs: inside.abs, shown: `${inside.rel} (in result ${result})`, parent };
  }

  async dispose(): Promise<void> {
    await this.native?.closeAll();
  }
}
