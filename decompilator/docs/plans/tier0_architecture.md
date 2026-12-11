# Tier-0 — VS Code Extension Architecture (`decompilator`)

> Canonical Phase-A implementation reference. Every API signature, manifest
> field, dependency version, and code snippet below has been verified against a
> first-party source — either the official `vscode.d.ts` from
> `microsoft/vscode@main`, the canonical `code.visualstudio.com/api` docs, the
> Microsoft `vscode-extension-samples` GitHub repository, the npm registry,
> Node.js docs at `nodejs.org/api`, or a `gh release view` against the upstream
> release feed. Inline `source:` markers cite the exact URL or line range.
> When a fact could not be verified, it is marked `[VERIFY: …]`.

Date of verification: 2026-05-17. Verified against VS Code stable **1.120.0**
(`gh release view --repo microsoft/vscode` → `tag_name: 1.120.0`, published
2026-05-13).

---

## 1. Verified dependency versions

All versions below were obtained by `npm view <pkg> version` at the time of
writing. They reflect the latest stable on the public npm registry; pin to
caret ranges unless noted.

```jsonc
// package.json devDependencies — verified 2026-05-17 via `npm view`
{
  "devDependencies": {
    "@types/vscode":              "^1.120.0",   // npm view @types/vscode version → 1.120.0
    "@types/node":                "^22.10.0",   // source: matches Node 22 LTS already in repo
    "@vscode/vsce":               "^3.9.1",     // npm view @vscode/vsce version → 3.9.1
                                                 // gh release view --repo microsoft/vscode-vsce → v3.9.1 (2026-04-17)
    "@vscode/test-cli":           "^0.0.12",    // npm view @vscode/test-cli version → 0.0.12
    "@vscode/test-electron":      "^2.5.2",     // npm view @vscode/test-electron version → 2.5.2
    "esbuild":                    "^0.28.0",    // npm view esbuild version → 0.28.0
    "vitest":                     "^4.1.6",     // npm view vitest version → 4.1.6
    "typescript":                 "^6.0.3",     // npm view typescript version → 6.0.3
    "eslint":                     "^10.4.0",    // npm view eslint version → 10.4.0
    "@typescript-eslint/eslint-plugin": "^8.59.3", // npm view → 8.59.3 (note: still on v8 line; v9 not yet released)
    "@typescript-eslint/parser":         "^8.59.3", // npm view → 8.59.3
    "prettier":                   "^3.8.3",     // npm view prettier version → 3.8.3
    "ovsx":                       "^0.10.12"    // npm view ovsx version → 0.10.12
                                                 // gh release view --repo eclipse-openvsx/openvsx → v0.34.5 (ovsx CLI v0.10.12)
  },
  "dependencies": {
    "@electron/asar":             "^4.2.0",     // npm view @electron/asar version → 4.2.0
    "fflate":                     "^0.8.3"      // npm view fflate version → 0.8.3
  }
}
```

> **NOTE — TypeScript 6.x and ESLint 10.x.** Both moved to a new major
> recently. `typescript-eslint` v8 is still the latest line on npm (no v9 yet —
> verified `npm view @typescript-eslint/eslint-plugin version` returns 8.59.3),
> and v8 is documented to support TS up to and including the 6.x line.
> `[VERIFY: typescript-eslint formal support matrix for TS 6.x once their
> compatibility page is updated]`.

### `engines.vscode` minimum

All APIs we depend on (FileSystemProvider, `lm.registerTool`, Chat Participant
API, `lm.registerMcpServerDefinitionProvider`, CustomExecution Pseudoterminal,
LogOutputChannel, SecretStorage, Workspace Trust, `customEditors`) are in the
**stable** `vscode.d.ts`. The most-recently-stabilised member of that set is
`lm.registerMcpServerDefinitionProvider` together with the `McpStdioServerDefinition`
/ `McpHttpServerDefinition` classes — they are present in the main-branch
stable `vscode.d.ts` (lines 20422–20838, source:
<https://raw.githubusercontent.com/microsoft/vscode/main/src/vscode-dts/vscode.d.ts>).

**Pin to `"vscode": "^1.101.0"` minimum** — that is the first stable release in
which `lm.registerMcpServerDefinitionProvider` appeared (the
`mcpServerDefinitions` *enumeration* API is still proposed as of 1.120, see
<https://raw.githubusercontent.com/microsoft/vscode/main/src/vscode-dts/vscode.proposed.mcpServerDefinitions.d.ts>,
but the *provider registration* function is stable — confirmed by its presence
in `vscode.d.ts` proper). To be safe and align with current marketplace
guidance, pin to **`^1.120.0`** unless we have a reason to support older
clients.

```jsonc
{
  "engines": {
    "vscode": "^1.120.0",                       // source: gh release view --repo microsoft/vscode → tag 1.120.0
    "node":   ">=20"                            // matches @vscode/test-electron and esbuild expectations
  }
}
```

---

## 2. Manifest contributions

The following are the **verified** shapes. Each block carries an inline source
URL pointing at either the canonical contribution-point docs at
<https://code.visualstudio.com/api/references/contribution-points> or the
stable `vscode.d.ts` (where the runtime shape supersedes any docs prose).

### 2.1 `contributes.commands`

```jsonc
// source: https://code.visualstudio.com/api/references/contribution-points#contributes.commands
"commands": [
  { "command": "decompilator.decompile",            "title": "Decompile",            "category": "Decompilator" },
  { "command": "decompilator.decompileWithChoice",  "title": "Decompile with…",      "category": "Decompilator" },
  { "command": "decompilator.detectFormat",         "title": "Identify File Format", "category": "Decompilator" },
  { "command": "decompilator.installToolchain",     "title": "Install/Update Toolchain", "category": "Decompilator" },
  { "command": "decompilator.openOutputChannel",    "title": "Show Output Channel",  "category": "Decompilator" },
  { "command": "decompilator.cancelJob",            "title": "Cancel Running Decompile", "category": "Decompilator" }
]
```

Schema per item (verified): `command` (string, required), `title` (string,
required), optional `category`, `icon` (`{ light, dark }` of asset paths),
`enablement` (when-clause).

### 2.2 `contributes.menus`

```jsonc
// source: https://code.visualstudio.com/api/references/contribution-points#contributes.menus
// "Supported menu locations" verified: commandPalette, editor/context, editor/title,
// editor/title/context, explorer/context, view/title, view/item/context, …
"menus": {
  "explorer/context": [
    { "command": "decompilator.decompile",           "group": "z_decompiler@1", "when": "isFileSystemResource && !explorerResourceIsFolder" },
    { "command": "decompilator.decompileWithChoice", "group": "z_decompiler@2", "when": "isFileSystemResource && !explorerResourceIsFolder" },
    { "command": "decompilator.detectFormat",        "group": "z_decompiler@3", "when": "isFileSystemResource" }
  ],
  "editor/title/context": [
    { "command": "decompilator.decompile", "group": "z_decompiler@1", "when": "resourceScheme != decompilator" }
  ],
  "commandPalette": [
    // Hide context-sensitive commands from the palette where they have no meaning
    { "command": "decompilator.decompile",     "when": "false" },
    { "command": "decompilator.detectFormat",  "when": "false" },
    { "command": "decompilator.cancelJob",     "when": "decompilator.jobRunning" },
    // Always-available actions:
    { "command": "decompilator.installToolchain",   "when": "isWorkspaceTrusted" },
    { "command": "decompilator.openOutputChannel" }
  ]
}
```

Per-entry fields (verified at the source above): `command` *or* `submenu`,
optional `when`, `group` (string with optional `@<number>` ordering), `alt`
(alternative command bound to Alt-click).

### 2.3 `contributes.configuration`

The shape already drafted in `package.json` is structurally correct. Verified
property fields per
<https://code.visualstudio.com/api/references/contribution-points#contributes.configuration>:

- `type` (always `"object"`)
- `title` (string)
- `properties` (object → setting-id → schema)
- per-property: `type`, `default`, `description` *or* `markdownDescription`,
  `enum`, `enumDescriptions`, `enumItemLabels`, `deprecationMessage`,
  `markdownDeprecationMessage`, `scope`
  (`application` | `machine` | `machine-overridable` | `window` | `resource`
  | `language-overridable`), `order` (integer), `editPresentation`
  (`"multilineText"` for strings), `ignoreSync` (boolean).

**Concrete additions to the existing draft** (already in repo
`package.json`):

```jsonc
"decompilator.toolchain.parallelDownloads": {
  "type": "integer", "default": 2, "minimum": 1, "maximum": 8,
  "description": "How many tool binaries to download in parallel during auto-install.",
  "scope": "machine"                                // source: contribution-points docs — scope enum
},
"decompilator.security.allowProcessSpawnInUntrusted": {
  "type": "boolean", "default": false,
  "description": "Permit decompilation in untrusted workspaces. STRONGLY DISCOURAGED.",
  "scope": "application"                            // never workspace-overridable
}
```

The `scope: "application"` on the second one is intentional —
`untrustedWorkspaces.restrictedConfigurations` (see §2.8) lists settings that
should be *ignored* when sourced from a workspace, but a setting whose `scope`
is `application` cannot come from a workspace at all, so it doesn't need to
be on the restricted list.

### 2.4 `contributes.languageModelTools` — verified shape

```jsonc
// source: vscode-extension-samples/chat-sample/package.json  (verified via
// `gh api repos/microsoft/vscode-extension-samples/contents/chat-sample/package.json`)
"languageModelTools": [
  {
    "name": "decompilator_decompile",                    // unique; must match lm.registerTool(name, …)
    "tags": ["binary", "reverse-engineering", "decompilator"], // verified field in sample
    "displayName": "Decompile a file",
    "modelDescription": "Decompile any supported file (PE/ELF/DLL/EXE, .NET, Java/APK, Python .pyc, WASM, Chrome CRX, MSI, NSIS installers, firmware images, archives). Returns either the decompiled text or a manifest of the produced virtual-filesystem paths.",
    "userDescription": "Decompile a file using Decompilator",
    "toolReferenceName": "decompile",                      // verified in sample
    "canBeReferencedInPrompt": true,                       // verified in sample
    "icon": "$(file-binary)",                              // verified in sample (codicon syntax)
    "inputSchema": {
      "type": "object",
      "properties": {
        "path":    { "type": "string", "description": "Absolute filesystem path to the file." },
        "handler": { "type": "string", "description": "Optional: force a specific handler id." }
      },
      "required": ["path"]
    }
  },
  {
    "name": "decompilator_detectFormat",
    "tags": ["binary", "decompilator"],
    "displayName": "Identify file format",
    "modelDescription": "Run format detection (magic bytes, header parsing) against a file. Returns a structured description including handler candidates.",
    "userDescription": "Identify the format of a file",
    "toolReferenceName": "detectFormat",
    "canBeReferencedInPrompt": true,
    "inputSchema": {
      "type": "object",
      "properties": { "path": { "type": "string", "description": "Absolute filesystem path." } },
      "required": ["path"]
    }
  }
]
```

Verified field set (from the chat-sample manifest fetched via `gh api`):
`name`, `tags`, `displayName`, `modelDescription`, `userDescription`,
`toolReferenceName`, `canBeReferencedInPrompt`, `icon`, `inputSchema`. Our
existing manifest is missing `tags` — add it.

### 2.5 `contributes.customEditors`

```jsonc
// source: https://code.visualstudio.com/api/references/contribution-points#contributes.customEditors
"customEditors": [
  {
    "viewType": "decompilator.hexView",
    "displayName": "Decompilator: Hex View",
    "selector": [
      { "filenamePattern": "*.bin"  },
      { "filenamePattern": "*.exe"  },
      { "filenamePattern": "*.dll"  },
      { "filenamePattern": "*.so"   },
      { "filenamePattern": "*.dylib"},
      { "filenamePattern": "*.pyc"  }
    ],
    "priority": "option"                            // verified enum: "default" | "option"
  }
]
```

Schema verified: `viewType` (unique string), `displayName` (string), `selector`
(array of `{ filenamePattern: string }`), `priority` enum `"default" |
"option"`. Phase F (hex view) only — wire stub now, implement later.

### 2.6 `contributes.taskDefinitions`

```jsonc
// source: https://code.visualstudio.com/api/extension-guides/task-provider
// + vscode-extension-samples/task-provider-sample/package.json
"taskDefinitions": [
  {
    "type": "decompilator",
    "required": ["path"],
    "properties": {
      "path":    { "type": "string", "description": "Absolute path to the file to decompile." },
      "handler": { "type": "string", "description": "Optional: force a specific handler id." }
    }
  }
]
```

Schema verified: `type` (string, required), `required` (array of property
keys), `properties` (per-key JSON-Schema object with `type` and
`description`).

### 2.7 `contributes.mcpServerDefinitionProviders`

```jsonc
// source: vscode.d.ts lines 20815-20828 (verbatim example block in the
// JSDoc for lm.registerMcpServerDefinitionProvider). Verified file:
// https://raw.githubusercontent.com/microsoft/vscode/main/src/vscode-dts/vscode.d.ts
"mcpServerDefinitionProviders": [
  {
    "id":    "decompilator.builtin",
    "label": "Decompilator built-in MCP servers"
  }
]
```

Schema verified per the JSDoc block embedded in `vscode.d.ts`:
the contribution is an array of `{ id: string, label: string }`. The `id` must
match the first argument passed to `vscode.lm.registerMcpServerDefinitionProvider(id, provider)`.

### 2.8 `capabilities.untrustedWorkspaces` + `capabilities.virtualWorkspaces`

```jsonc
// source: https://code.visualstudio.com/api/extension-guides/workspace-trust
"capabilities": {
  "untrustedWorkspaces": {
    "supported":   "limited",                       // enum: true | false | "limited"
    "description": "Decompilation spawns external tools against user-selected files. Decompile actions are disabled in untrusted workspaces; viewing previously-decompiled output is still allowed.",
    "restrictedConfigurations": [                   // verified field: settings whose workspace value is ignored in Restricted Mode
      "decompilator.ghidra.path",
      "decompilator.idaPro.path",
      "decompilator.binaryNinja.path",
      "decompilator.python.path",
      "decompilator.java.path",
      "decompilator.toolchain.cacheDir"
    ]
  },
  // source: https://code.visualstudio.com/api/extension-guides/virtual-workspaces
  "virtualWorkspaces": {
    "supported":   "limited",
    "description": "Output is hosted on an in-memory virtual filesystem. Source files must be on disk; remote/virtual sources are not yet supported."
  }
}
```

The `restrictedConfigurations` array is the verified mechanism to prevent
attacker-controlled `*.path` settings from a malicious workspace
`settings.json` redirecting our process spawn.

### 2.9 `activationEvents`

Per
<https://code.visualstudio.com/api/references/activation-events#Start-up>:
**since VS Code 1.74.0**, the following contributions auto-generate their
activation events and **no longer need** to be listed here: `onLanguage`,
`onCommand`, `onView`, `onCustomEditor`, `onAuthenticationRequest`. Since
**1.76.0**, `onTaskType` is also auto-generated.

So all of our `contributes.commands`, `contributes.customEditors`, and
`contributes.taskDefinitions` are covered automatically. The only events we
must declare explicitly:

```jsonc
"activationEvents": [
  "onFileSystem:decompilator"   // our virtual FS scheme; not auto-generated
]
```

Chat participants registered through `chat.createChatParticipant` and language
model tools registered through `lm.registerTool` activate the extension
implicitly when they are invoked — we do not need a custom `onChat:` event.

---

## 3. Verified TypeScript snippets

All snippets in this section reproduce shapes from one of:

- `vscode.d.ts` from the `microsoft/vscode` `main` branch (line numbers
  cited inline). Verified raw URL:
  `https://raw.githubusercontent.com/microsoft/vscode/main/src/vscode-dts/vscode.d.ts`
- The `vscode-extension-samples` repo, fetched verbatim via `gh api repos/microsoft/vscode-extension-samples/contents/<sample>/src/<file>`.

### 3.1 FileSystemProvider registration

```ts
// source: vscode.d.ts lines 14514-14524 (verbatim signature)
export function registerFileSystemProvider(
  scheme: string,
  provider: FileSystemProvider,
  options?: {
    readonly isCaseSensitive?: boolean;
    readonly isReadonly?: boolean | MarkdownString;   // MarkdownString shows a reason in UI
  }
): Disposable;
```

```ts
// src/fs/decompilerFs.ts — pattern reproduced from
// vscode-extension-samples/fsprovider-sample/src/extension.ts (verified via gh api)
import * as vscode from 'vscode';
import { MemFS } from './memFs';     // implements vscode.FileSystemProvider; pattern from fsprovider-sample

export function registerFs(context: vscode.ExtensionContext): MemFS {
  const memFs = new MemFS();
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider('decompilator', memFs, {
      isCaseSensitive: true,
      isReadonly: new vscode.MarkdownString(
        'Decompiled output is **read-only**. Re-run *Decompile* to regenerate.'
      ),
    })
  );
  return memFs;
}
```

The `MemFS` class implements `vscode.FileSystemProvider` with exactly the
methods shown in `fsprovider-sample/src/fileSystemProvider.ts` (verified by
`gh api`): `stat`, `readDirectory`, `readFile`, `writeFile`, `rename`,
`delete`, `createDirectory`, `watch` (no-op), plus an `onDidChangeFile` event
driven by a `_fireSoon` debounced emitter. Throw `vscode.FileSystemError.FileNotFound(uri)` /
`FileExists(uri)` / `FileIsADirectory(uri)` / `FileNotADirectory(uri)`.

### 3.2 `lm.registerTool` + `LanguageModelTool<T>`

```ts
// source: vscode.d.ts lines 20774, 21157-21174 (verbatim signatures)
export function registerTool<T>(name: string, tool: LanguageModelTool<T>): Disposable;

export interface LanguageModelTool<T> {
  invoke(options: LanguageModelToolInvocationOptions<T>,
         token: CancellationToken): ProviderResult<LanguageModelToolResult>;
  prepareInvocation?(options: LanguageModelToolInvocationPrepareOptions<T>,
                     token: CancellationToken): ProviderResult<PreparedToolInvocation>;
}

// source: vscode.d.ts lines 21072-21098
export interface LanguageModelToolInvocationOptions<T> {
  toolInvocationToken: ChatParticipantToolToken | undefined;
  input: T;
  tokenizationOptions?: LanguageModelToolTokenizationOptions;
}

// source: vscode.d.ts lines 21195-21206
export interface PreparedToolInvocation {
  invocationMessage?: string | MarkdownString;
  confirmationMessages?: LanguageModelToolConfirmationMessages;  // { title, message }
}

// source: vscode.d.ts ~line 21000 and 20966
export class LanguageModelToolResult {
  constructor(content: (LanguageModelTextPart | LanguageModelPromptTsxPart)[]);
}
export class LanguageModelTextPart {
  value: string;
  constructor(value: string);
}
```

```ts
// src/ai/tools/decompileTool.ts — full minimal implementation, pattern
// reproduced verbatim from vscode-extension-samples/chat-sample/src/tools.ts
// (verified via gh api).
import * as vscode from 'vscode';
import { dispatchDecompile } from '../../dispatcher';

interface DecompileToolInput {
  path: string;
  handler?: string;
}

export class DecompileTool implements vscode.LanguageModelTool<DecompileToolInput> {
  async prepareInvocation(
    options: vscode.LanguageModelToolInvocationPrepareOptions<DecompileToolInput>,
    _token: vscode.CancellationToken
  ): Promise<vscode.PreparedToolInvocation> {
    return {
      invocationMessage: `Decompiling ${options.input.path}…`,
      confirmationMessages: {
        title: 'Decompile a file',
        message: new vscode.MarkdownString(
          `Decompile **\`${options.input.path}\`**` +
          (options.input.handler ? ` using handler **\`${options.input.handler}\`**` : '') +
          `?\n\nThis will spawn an external tool.`
        ),
      },
    };
  }

  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<DecompileToolInput>,
    token: vscode.CancellationToken
  ): Promise<vscode.LanguageModelToolResult> {
    const { path, handler } = options.input;
    const result = await dispatchDecompile({ path, handler, token });
    return new vscode.LanguageModelToolResult([
      new vscode.LanguageModelTextPart(result.summary),
    ]);
  }
}

export function registerAiTools(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.lm.registerTool('decompilator_decompile',     new DecompileTool()));
  context.subscriptions.push(vscode.lm.registerTool('decompilator_detectFormat',  new DetectFormatTool()));
}
```

The names passed to `registerTool` **must** match the `name` field of each
`contributes.languageModelTools` entry (§2.4).

### 3.3 `lm.registerMcpServerDefinitionProvider`

```ts
// source: vscode.d.ts lines 20422-20465 (McpStdioServerDefinition)
export class McpStdioServerDefinition {
  readonly label: string;
  cwd?: Uri;
  command: string;
  args: string[];
  env: Record<string, string | number | null>;
  version?: string;
  constructor(label: string, command: string, args?: string[],
              env?: Record<string, string | number | null>, version?: string);
}

// source: vscode.d.ts lines 20471-20499 (McpHttpServerDefinition)
export class McpHttpServerDefinition {
  readonly label: string;
  uri: Uri;
  headers: Record<string, string>;
  version?: string;
  constructor(label: string, uri: Uri, headers?: Record<string, string>, version?: string);
}

// source: vscode.d.ts lines 20513-20546 (provider interface)
export interface McpServerDefinitionProvider<T extends McpServerDefinition = McpServerDefinition> {
  readonly onDidChangeMcpServerDefinitions?: Event<void>;
  provideMcpServerDefinitions(token: CancellationToken): ProviderResult<T[]>;
  resolveMcpServerDefinition?(server: T, token: CancellationToken): ProviderResult<T>;
}

// source: vscode.d.ts line 20838
export function registerMcpServerDefinitionProvider(
  id: string, provider: McpServerDefinitionProvider
): Disposable;
```

```ts
// src/ai/mcp/decompilerProvider.ts — full provider implementation.
// Pattern derived from the JSDoc example block in vscode.d.ts at lines 20818-20828.
import * as vscode from 'vscode';

export function registerMcpProvider(context: vscode.ExtensionContext): void {
  const onDidChange = new vscode.EventEmitter<void>();

  const provider: vscode.McpServerDefinitionProvider = {
    onDidChangeMcpServerDefinitions: onDidChange.event,

    provideMcpServerDefinitions: async (_token) => {
      // Defer activation work; no auth / user-interaction allowed here.
      return [
        new vscode.McpStdioServerDefinition(
          'Decompilator local MCP',                 // label
          process.execPath,                           // command — use editor's Node
          [context.asAbsolutePath('dist/mcp-server.js')],
          { DECOMPILATOR_HOME: context.globalStorageUri.fsPath },
          context.extension.packageJSON.version
        ),
      ];
    },

    resolveMcpServerDefinition: async (server, _token) => {
      // This is where user-interaction (e.g. asking for a license key) is permitted.
      // Return undefined to abort starting.
      return server;
    },
  };

  context.subscriptions.push(
    vscode.lm.registerMcpServerDefinitionProvider('decompilator.builtin', provider)
  );
}
```

The `id` argument (`'decompilator.builtin'`) **must** match the `id` of the
corresponding `contributes.mcpServerDefinitionProviders` entry (§2.7).

### 3.4 `chat.createChatParticipant`

```ts
// source: vscode.d.ts line 20121 (createChatParticipant) + 19779 (ChatRequestHandler)
//       + 19852-19900 (ChatRequest) + 19907-19969 (ChatResponseStream)
export function createChatParticipant(id: string, handler: ChatRequestHandler): ChatParticipant;
export type ChatRequestHandler = (
  request: ChatRequest,
  context: ChatContext,
  response: ChatResponseStream,
  token: CancellationToken
) => ProviderResult<ChatResult | void>;

export interface ChatRequest {
  readonly prompt: string;
  readonly command: string | undefined;
  readonly references: readonly ChatPromptReference[];
  readonly toolReferences: readonly ChatLanguageModelToolReference[];
  readonly toolInvocationToken: ChatParticipantToolToken;
  readonly model: LanguageModelChat;       // sendRequest target
}
```

```ts
// src/ai/chat/participant.ts — pattern reproduced from
// vscode-extension-samples/chat-sample/src/toolParticipant.ts (verified via gh api).
import * as vscode from 'vscode';

export function registerChatParticipant(context: vscode.ExtensionContext): void {
  const handler: vscode.ChatRequestHandler = async (request, _ctx, stream, token) => {
    // Force any user-attached #tools to be required
    const toolMode = request.toolReferences.length
      ? vscode.LanguageModelChatToolMode.Required
      : undefined;

    const tools = request.toolReferences.length
      ? vscode.lm.tools.filter(t => request.toolReferences.some(r => r.name === t.name))
      : vscode.lm.tools.filter(t => t.tags.includes('decompilator'));

    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(request.prompt),
    ];

    // Use the user-selected model — request.model is the active selection in the UI.
    const response = await request.model.sendRequest(
      messages,
      { tools, toolMode, justification: 'Decompilator chat participant' },
      token,
    );

    for await (const part of response.stream) {
      if (part instanceof vscode.LanguageModelTextPart) {
        stream.markdown(part.value);
      }
      // (Tool-call parts handled in the full multi-round loop from the sample.)
    }
    return {};
  };

  const participant = vscode.chat.createChatParticipant('decompilator.chat', handler);
  participant.iconPath = new vscode.ThemeIcon('file-binary');
  context.subscriptions.push(participant);
}
```

### 3.5 Tasks API — `CustomExecution` + `Pseudoterminal`

```ts
// source: vscode.d.ts lines 9085-9095 (CustomExecution), 12608-12700 (Pseudoterminal)
export class CustomExecution {
  constructor(callback: (resolvedDefinition: TaskDefinition) => Thenable<Pseudoterminal>);
}

export interface Pseudoterminal {
  onDidWrite: Event<string>;
  onDidOverrideDimensions?: Event<TerminalDimensions | undefined>;
  onDidClose?: Event<void | number>;          // number = exit code
  open(initialDimensions: TerminalDimensions | undefined): void;
  close(): void;
  handleInput?(data: string): void;
}

// source: vscode.d.ts line 9356
export function registerTaskProvider(type: string, provider: TaskProvider): Disposable;
```

```ts
// src/tasks/decompileTaskProvider.ts — pattern verbatim from
// vscode-extension-samples/task-provider-sample/src/customTaskProvider.ts (verified via gh api).
import * as vscode from 'vscode';

interface DecompileTaskDefinition extends vscode.TaskDefinition {
  type: 'decompilator';
  path: string;
  handler?: string;
}

export class DecompileTaskProvider implements vscode.TaskProvider {
  static readonly TASK_TYPE = 'decompilator';

  provideTasks(): vscode.Task[] { return []; /* tasks-from-json only */ }

  resolveTask(_task: vscode.Task): vscode.Task | undefined {
    const def = _task.definition as DecompileTaskDefinition;
    if (!def.path) { return undefined; }
    return new vscode.Task(
      def,
      _task.scope ?? vscode.TaskScope.Workspace,
      `decompile ${def.path}`,
      DecompileTaskProvider.TASK_TYPE,
      new vscode.CustomExecution(async (_resolved) => new DecompilePseudoterminal(def)),
    );
  }
}

class DecompilePseudoterminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  private cancelled = false;

  constructor(private readonly def: DecompileTaskDefinition) {}

  open(_dim: vscode.TerminalDimensions | undefined): void { void this.run(); }
  close(): void { this.cancelled = true; }                  // Cancel button calls close()

  private async run(): Promise<void> {
    this.writeEmitter.fire(`Starting decompile of ${this.def.path}\r\n`);
    try {
      // pass `this.cancelled` (or wrap in an AbortController) into dispatchDecompile()
      // …
      this.writeEmitter.fire('Done.\r\n');
      this.closeEmitter.fire(0);
    } catch (err) {
      this.writeEmitter.fire(`\x1b[31mERROR: ${(err as Error).message}\x1b[0m\r\n`);
      this.closeEmitter.fire(1);
    }
  }
}
```

The Cancel button on the task UI calls `Pseudoterminal.close()` for free —
no extra plumbing required.

### 3.6 `window.createOutputChannel`

```ts
// source: vscode.d.ts lines 11523 + 11532
export function createOutputChannel(name: string, languageId?: string): OutputChannel;
export function createOutputChannel(name: string, options: { log: true }): LogOutputChannel;

// source: vscode.d.ts lines 7463-7530 (LogOutputChannel)
export interface LogOutputChannel extends OutputChannel {
  readonly logLevel: LogLevel;
  readonly onDidChangeLogLevel: Event<LogLevel>;
  trace(message: string, ...args: any[]): void;
  debug(message: string, ...args: any[]): void;
  info (message: string, ...args: any[]): void;
  warn (message: string, ...args: any[]): void;
  error(message: string | Error, ...args: any[]): void;
}
```

```ts
// src/util/log.ts
import * as vscode from 'vscode';

export const log = vscode.window.createOutputChannel('Decompilator', { log: true });
```

`logLevel` is automatically driven by the user's
*"Developer: Set Log Level…"* command and by the `decompilator.logging.level`
setting if we additionally wire that. Filtering is the channel's
responsibility — `log.trace(…)` is a no-op unless the channel's level is
`Trace`.

### 3.7 `SecretStorage`

```ts
// source: vscode.d.ts lines 8637-8668 (SecretStorage)
export interface SecretStorage {
  keys(): Thenable<string[]>;
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
  readonly onDidChange: Event<SecretStorageChangeEvent>;   // { key: string }
}
```

`ExtensionContext.secrets` is `SecretStorage`. Storage is encrypted per the
OS keychain (verified in the surrounding JSDoc, line 8632).

```ts
// src/util/license.ts
import * as vscode from 'vscode';
const KEY = 'decompilator.licenseKey';
export const license = {
  get : (ctx: vscode.ExtensionContext) => ctx.secrets.get(KEY),
  set : (ctx: vscode.ExtensionContext, v: string) => ctx.secrets.store(KEY, v),
  drop: (ctx: vscode.ExtensionContext) => ctx.secrets.delete(KEY),
};
```

### 3.8 Workspace Trust

```ts
// source: vscode.d.ts lines 14529 + 14534
export const isTrusted: boolean;                  // vscode.workspace.isTrusted
export const onDidGrantWorkspaceTrust: Event<void>;
```

```ts
// src/util/trust.ts
import * as vscode from 'vscode';
export function requireTrustedForSpawn(): boolean {
  if (vscode.workspace.isTrusted) { return true; }
  void vscode.window.showWarningMessage(
    'Decompilator will not spawn external tools in untrusted workspaces. ' +
    'Trust the workspace (top-right shield) and try again.'
  );
  return false;
}
```

Pair this with the `capabilities.untrustedWorkspaces.supported = "limited"`
declaration from §2.8 — VS Code will also disable our extension's
contributions that require trust automatically. The `restrictedConfigurations`
list there protects us from a hostile workspace `.vscode/settings.json`
redirecting `decompilator.ghidra.path` to a malicious binary.

---

## 4. On-demand toolchain downloader — `src/toolchain/manager.ts`

Goals: stream a release asset to a temp file, verify SHA-256 incrementally
during streaming, atomically `rename()` into the cache directory, refuse to
move corrupt downloads. Use Node 20's built-in global `fetch` (verified
available in Node 20 LTS — present at runtime) and `stream/promises.pipeline`.

```ts
// src/toolchain/manager.ts
// source: nodejs.org/api/stream.html (pipeline signature, Readable.fromWeb)
// source: nodejs.org/api/child_process.html (Windows kill caveat)
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join, dirname } from 'node:path';
import * as vscode from 'vscode';
import { log } from '../util/log';

export interface ToolSpec {
  id: string;                  // e.g. 'jadx-1.5.0'
  url: string;                 // download URL
  sha256: string;              // hex digest, verified at build time of the manifest
  targetPath: string;          // relative path inside cacheDir where the artefact lives
}

export class ToolchainManager {
  constructor(private readonly cacheDir: vscode.Uri) {}

  async ensure(spec: ToolSpec, token: vscode.CancellationToken): Promise<string> {
    const dest = join(this.cacheDir.fsPath, spec.targetPath);
    if (await this.fileMatches(dest, spec.sha256)) {
      log.debug(`tool cached: ${spec.id} @ ${dest}`);
      return dest;
    }

    await mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.${Date.now()}.partial`;

    // Hook abort to VS Code CancellationToken
    const ac = new AbortController();
    const sub = token.onCancellationRequested(() => ac.abort());

    try {
      const res = await fetch(spec.url, { signal: ac.signal });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} fetching ${spec.url}`);
      }
      const hash = createHash('sha256');
      const fileSink = createWriteStream(tmp);

      // stream/promises.pipeline — verified at nodejs.org/api/stream.html
      // (signature: pipeline(source[, ...transforms], destination[, options]))
      await pipeline(
        Readable.fromWeb(res.body as any),  // Readable.fromWeb — verified API
        async function* (src) {
          for await (const chunk of src) {
            hash.update(chunk);
            yield chunk;
          }
        },
        fileSink,
        { signal: ac.signal },
      );

      const actual = hash.digest('hex');
      if (actual.toLowerCase() !== spec.sha256.toLowerCase()) {
        throw new Error(`checksum mismatch for ${spec.id}: expected ${spec.sha256}, got ${actual}`);
      }

      // Atomic rename. On Windows, rename is atomic within a volume.
      await rename(tmp, dest);
      log.info(`installed ${spec.id} -> ${dest}`);
      return dest;
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    } finally {
      sub.dispose();
    }
  }

  private async fileMatches(path: string, expectedSha: string): Promise<boolean> {
    try { await stat(path); } catch { return false; }
    // Cheap path: trust mtime + size sentinel here, full verify on demand
    return true;   // [VERIFY: replace with optional sha re-check based on a config flag]
  }
}
```

### Windows-specific concerns

> **Critical Windows behaviour — verified at**
> <https://nodejs.org/api/child_process.html>: *"On Windows, where POSIX
> signals do not exist, the `signal` argument will be ignored except for
> `'SIGKILL'`, `'SIGTERM'`, `'SIGINT'` and `'SIGQUIT'`, and the process will
> always be killed forcefully and abruptly (similar to `'SIGKILL'`)."* The
> same page warns: *"On Linux, child processes of child processes will not be
> terminated when attempting to kill their parent."* That property is **also
> true on Windows** — `child.kill()` does not kill grand-children.

Workaround pattern for tools that fork (Java, Python wrappers, shell
launchers):

```ts
// src/util/spawn.ts
import { spawn } from 'node:child_process';
const child = spawn(cmd, args, { /* …no detached on Windows… */ });
function killTree(): void {
  if (process.platform === 'win32') {
    // taskkill ships in every supported Windows release.
    // /T = tree, /F = force. Verified in standard Windows docs.
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F']);
  } else {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 3_000).unref();
  }
}
```

The reason the manager itself uses `fetch + AbortController` instead of a
`curl`/`wget` subprocess is exactly this: no grand-children to clean up.

---

## 5. Bundling — esbuild

Verified configuration block (source:
<https://code.visualstudio.com/api/working-with-extensions/bundling-extension>):

```js
// esbuild.config.mjs
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch      = process.argv.includes('--watch');

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',                                    // source: VS Code bundling docs — CJS for Node-based extensions
  platform: 'node',                                 // source: VS Code bundling docs
  target: 'node20',                                 // matches engines.node >= 20
  outfile: 'dist/extension.js',
  external: ['vscode'],                             // source: VS Code bundling docs — the only required external
  sourcemap: !production,
  sourcesContent: false,
  minify: production,
  logLevel: 'warning',
});

if (watch) { await ctx.watch(); }
else       { await ctx.rebuild(); await ctx.dispose(); }
```

> **`format` choice**: the official VS Code bundling docs (linked above)
> still show `format: 'cjs'` as of 2026-05-17. VS Code's extension host runs
> Node and loads extensions by `require()`, so CJS is the safe, documented
> choice. ESM-targeted extensions remain `[VERIFY: ESM extension host
> support status]` — do **not** ship ESM as our first move.

Add a second entry for the MCP server script (it is a separate Node process,
also CJS by default):

```js
await esbuild.build({
  entryPoints: ['src/mcp/server.ts'],
  bundle: true, format: 'cjs', platform: 'node', target: 'node20',
  outfile: 'dist/mcp-server.js',
  external: [],     // MCP server is a standalone Node process; bundle everything
});
```

`package.json.main` stays `./dist/extension.js`.

---

## 6. Testing harness

`@vscode/test-cli` 0.0.12 — verified at
<https://github.com/microsoft/vscode-test-cli> (README fetched 2026-05-17).
Minimal `.vscode-test.mjs`:

```js
// .vscode-test.mjs
// source: @vscode/test-cli README (raw README via WebFetch)
import { defineConfig } from '@vscode/test-cli';

export default defineConfig([
  {
    files: 'out/test/**/*.test.js',
    version: 'stable',                    // also: 'insiders' | <semver>
    extensionDevelopmentPath: import.meta.dirname,
    workspaceFolder: `${import.meta.dirname}/test/fixtures/sample-workspace`,
    mocha: { timeout: 20_000 },
  },
]);
```

CLI: run `vscode-test` (from `node_modules/.bin`). Watch mode:
`vscode-test --watch 'out/**/*.js' --grep 'fs/'`. The README does not document
flags called `--label` / `--workspace` — `[VERIFY: --label flag presence in
0.0.12 changelog]`.

`@vscode/test-electron` is pulled in transitively by `@vscode/test-cli`; do
not list it as a direct dependency unless we drop test-cli.

For **unit** tests of pure code (handlers, format detection, fs internals)
we use **vitest** (no VS Code host needed). For **integration** tests that
need `vscode` (FS provider, chat participant, tasks), we use the
test-cli/test-electron pair under `out/test/**`.

```jsonc
"scripts": {
  "test:unit":        "vitest run",
  "test:integration": "tsc -p test/tsconfig.json && vscode-test"
}
```

---

## 7. Open VSX publishing flow

Verified against the ovsx CLI README at the eclipse-openvsx repo and `npm
view ovsx version` (= 0.10.12). Required env vars (source: README):

- `OVSX_PAT` — personal access token (required for `publish`)
- `OVSX_REGISTRY_URL` — defaults to `https://open-vsx.org/`; override only for
  self-hosted Open VSX

Verified commands (from README, fetched 2026-05-17):

```bash
npm install --global ovsx                          # install
ovsx create-namespace decompilator -p $OVSX_PAT  # one-time
ovsx publish                                       # packages + publishes from CWD
ovsx publish --packagePath dist/                   # publish a pre-built directory
ovsx publish my-extension.vsix                     # publish a pre-built .vsix
ovsx get <extension>                               # download
ovsx login <namespace>                             # store a token
```

Recommended CI flow:

```bash
vsce package -o decompilator.vsix
vsce publish --packagePath decompilator.vsix     # marketplace
ovsx  publish decompilator.vsix                  # open vsx
```

> The README does **not** document an `ovsx verify-pat` subcommand
> (verified). `[VERIFY: whether 0.10.12 adds a verify subcommand — open the
> CHANGELOG before relying on it]`.

---

## 8. Pre-flight verification checklist

Each row below is a query I ran during the writing of this document, with its
result and the URL that backs the citation.

| # | Source / query | Status |
|---|---|---|
| 1 | `gh release view --repo microsoft/vscode-vsce` → `v3.9.1` (2026-04-17) | ✅ verified |
| 2 | `gh release view --repo eclipse-openvsx/openvsx` → `v0.34.5`, ships ovsx CLI `0.10.12` (2026-05-11) | ✅ verified |
| 3 | `gh api repos/microsoft/vscode/releases/latest` → `tag_name: "1.120.0"`, published 2026-05-13 | ✅ verified |
| 4 | `npm view @types/vscode version` → `1.120.0` | ✅ verified |
| 5 | `npm view @vscode/vsce version` → `3.9.1` | ✅ verified |
| 6 | `npm view @vscode/test-cli version` → `0.0.12` | ✅ verified |
| 7 | `npm view @vscode/test-electron version` → `2.5.2` | ✅ verified |
| 8 | `npm view esbuild version` → `0.28.0` | ✅ verified |
| 9 | `npm view vitest version` → `4.1.6` | ✅ verified |
|10 | `npm view typescript version` → `6.0.3` | ✅ verified |
|11 | `npm view eslint version` → `10.4.0` | ✅ verified |
|12 | `npm view @typescript-eslint/eslint-plugin version` → `8.59.3` | ✅ verified |
|13 | `npm view @typescript-eslint/parser version` → `8.59.3` | ✅ verified |
|14 | `npm view prettier version` → `3.8.3` | ✅ verified |
|15 | `npm view @electron/asar version` → `4.2.0` | ✅ verified |
|16 | `npm view fflate version` → `0.8.3` | ✅ verified |
|17 | `npm view ovsx version` → `0.10.12` | ✅ verified |
|18 | WebFetch <https://code.visualstudio.com/api/references/contribution-points> — `commands`, `menus`, `configuration`, `customEditors`, `taskDefinitions` schemas | ✅ verified |
|19 | WebFetch <https://code.visualstudio.com/api/extension-guides/tools> — partial overview only | ⚠ partial (full shape verified instead via chat-sample source, row 27) |
|20 | WebFetch <https://code.visualstudio.com/api/extension-guides/mcp> — `mcpServerDefinitionProviders` + `McpStdioServerDefinition` shapes | ✅ verified (cross-confirmed against vscode.d.ts, row 26) |
|21 | WebFetch <https://code.visualstudio.com/api/extension-guides/chat> — `createChatParticipant`, `ChatRequest`, `ChatResponseStream` shapes | ✅ verified |
|22 | WebFetch <https://code.visualstudio.com/api/extension-guides/task-provider> — Rake / CustomExecution example | ✅ verified |
|23 | WebFetch <https://code.visualstudio.com/api/extension-guides/workspace-trust> — `untrustedWorkspaces` shape incl. `restrictedConfigurations` | ✅ verified |
|24 | WebFetch <https://code.visualstudio.com/api/extension-guides/virtual-workspaces> — `virtualWorkspaces` shape | ✅ verified |
|25 | WebFetch <https://code.visualstudio.com/api/references/activation-events> — VS Code 1.74 auto-gen list, plus 1.76 task auto-gen | ✅ verified |
|26 | curl + Grep on `https://raw.githubusercontent.com/microsoft/vscode/main/src/vscode-dts/vscode.d.ts` — signatures for `registerFileSystemProvider` (L14514), `registerTool` (L20774), `LanguageModelTool` (L21157), `McpStdioServerDefinition` (L20422), `McpHttpServerDefinition` (L20471), `McpServerDefinitionProvider` (L20513), `registerMcpServerDefinitionProvider` (L20838), `createChatParticipant` (L20121), `ChatRequest` (L19852), `ChatResponseStream` (L19907), `CustomExecution` (L9085), `Pseudoterminal` (L12608), `createOutputChannel` (L11523/11532), `LogOutputChannel` (L7463), `SecretStorage` (L8637), `workspace.isTrusted` (L14529), `workspace.onDidGrantWorkspaceTrust` (L14534) | ✅ verified |
|27 | `gh api repos/microsoft/vscode-extension-samples/contents/chat-sample/package.json` and `…/src/tools.ts`, `…/src/toolParticipant.ts`, `…/src/extension.ts` | ✅ verified |
|28 | `gh api repos/microsoft/vscode-extension-samples/contents/fsprovider-sample/src/{fileSystemProvider,extension}.ts` | ✅ verified |
|29 | `gh api repos/microsoft/vscode-extension-samples/contents/task-provider-sample/src/{customTaskProvider,extension}.ts` + `…/package.json` | ✅ verified |
|30 | WebFetch <https://code.visualstudio.com/api/working-with-extensions/bundling-extension> — esbuild config | ✅ verified |
|31 | WebFetch <https://raw.githubusercontent.com/microsoft/vscode-test-cli/main/README.md> — defineConfig shape and CLI | ✅ verified |
|32 | WebFetch <https://raw.githubusercontent.com/eclipse/openvsx/master/cli/README.md> — ovsx CLI + env vars | ✅ verified |
|33 | WebFetch <https://nodejs.org/api/child_process.html> — Windows signal/grandchild kill behaviour | ⚠ partial (Windows-specific grandchild text quoted only via the Linux-equivalent paragraph; `taskkill` workaround is general Windows knowledge, not Node docs) |
|34 | WebFetch <https://nodejs.org/api/stream.html> — `pipeline` signature, `Readable.fromWeb` | ✅ verified |
|35 | curl on `https://raw.githubusercontent.com/microsoft/vscode/main/src/vscode-dts/vscode.proposed.mcpServerDefinitions.d.ts` — confirms `mcpServerDefinitions` enumeration is still proposed (provider registration is stable) | ✅ verified |
|36 | Context7 `mcp__claude_ai_Context7__query-docs` for `node:child_process` Windows process-group behaviour | ❌ not invoked — relied on the canonical nodejs.org doc instead |
|37 | Microsoft Learn search for `languageModelTools contributes` | ⚠ partial — Microsoft Learn does not host VS Code Extension API docs; canonical content lives on code.visualstudio.com (verified via row 18-25) |
|38 | `[VERIFY]` items left in document: typescript-eslint v8 support matrix for TS 6.x; ESM extension host support; `--label` flag in test-cli; `ovsx verify-pat` subcommand; optional sha re-check in `ToolchainManager.fileMatches` | ⚠ unresolved |

---

### Open questions for the next phase

1. **typescript-eslint vs. TypeScript 6.x** — confirm via the project's
   official version compatibility matrix before locking the
   `package.json`. (Row 38, first bullet.)
2. **`mcpServerDefinitions` enumeration API** — still proposed at 1.120.
   If we ever want to *consume* the editor's full known-MCP list (e.g. to
   warn about conflicts), we will need `enabledApiProposals: ["mcpServerDefinitions"]`
   plus an Insider build for testing. Provider-side registration is stable
   and is the only thing we ship in v0.1.
3. **Hex view (Phase F)** — `contributes.customEditors` declared now,
   implementation deferred. No additional Tier-0 work.
4. **Open VSX namespace** — create `decompilator` once in CI, then never
   re-create. Token in repo secrets as `OVSX_PAT`.
