/**
 * The AI tool layer: tools an agent (Copilot, Claude, Codex...) calls to identify,
 * decompile and read files. No VS Code here; `src/vscode/ai.ts` registers the tools as
 * language-model tools, and `src/mcp` serves them over MCP.
 */
export { AiError, PromptPolicy, RootsPolicy, isInside, type AccessPolicy } from './access.js';
export { describeCall, type CallDescription } from './confirm.js';
export type { NativeDecompiled, NativeFile, NativeFunction, NativeProvider, NativeSession, NativeString, Page, PageQuery } from './native.js';
export { refuseDownloads } from './offline.js';
export { renderOutput, type ToolOutput, type UntrustedPart } from './output.js';
export { resultId } from './results.js';
export type { JsonSchema } from './schema.js';
export { AiService, type AiCall, type AiContext, type AiToolDefinition } from './service.js';
export { sessionProvider, type ApiSession, type ApiSessions, type SessionProviderOptions } from './sessionAdapter.js';
export { coreTools, createAiService } from './tools.js';
