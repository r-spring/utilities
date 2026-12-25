import type { Register } from 'claude-code'

const FENCED = /```[\s\S]*?```/g
const INLINE = /`([^`\n]+)`/g

/** Each distinct inline code span in a reply, in order; fenced blocks already have their own copy control. */
export function spans(text: string): string[] {
  const out: string[] = []
  for (const match of text.replace(FENCED, '').matchAll(INLINE)) {
    const code = (match[1] ?? '').trim()
    if (code && !out.includes(code)) out.push(code)
  }
  return out
}

// A span is a command when its first word is one of these programs, a PowerShell Verb-Noun cmdlet, or a script path.
const PROGRAMS = new Set([
  'git', 'gh', 'python', 'python3', 'py', 'pip', 'node', 'npm', 'npx', 'claude', 'codex', 'gcloud', 'bq', 'gsutil',
  'pwsh', 'powershell', 'cmd', 'code', 'pytest', 'docker', 'kubectl', 'curl', 'winget', 'brew', 'rclone', 'bash', 'sh',
  'make', 'cargo', 'go', 'uv', 'pnpm', 'yarn', 'bun', 'deno', 'adb', 'ssh', 'scp', 'cd', 'ls', 'cat',
])
// On Windows these run in Git Bash; everything else runs in PowerShell.
const BASH_PROGRAMS = new Set(['bash', 'sh', 'make'])
const DESTRUCTIVE = /\b(Remove-Item|rm|rmdir|del|Stop-Process|Format-Volume|Clear-Content)\b|git\s+(push\s+.*--force|reset\s+--hard|clean\b)|\bDROP\b/i

/** The terminal a command goes to: PowerShell or Git Bash on Windows, the editor's default terminal elsewhere. */
export type Shell = 'pwsh' | 'bash' | 'default'

/** The programs a person added in the mod's options. */
export type Programs = { extra: ReadonlySet<string>; bash: ReadonlySet<string> }

/** The names in an option's value, split on spaces and commas. */
export const names = (value: unknown): Set<string> => new Set(String(value ?? '').split(/[\s,]+/).filter(Boolean))

const NO_PROGRAMS: Programs = { extra: new Set(), bash: new Set() }

/** Which Windows terminal a span runs in, or null when it is not a command (a file name, a SHA, a word). */
export function shellOf(code: string, more: Programs = NO_PROGRAMS): 'pwsh' | 'bash' | null {
  const first = code.split(/\s+/)[0] ?? ''
  if (/^(\.\/|~\/)|\.sh$/.test(first) || BASH_PROGRAMS.has(first) || more.bash.has(first)) return 'bash'
  if (/^[A-Z][a-z]+-[A-Z][A-Za-z]+$/.test(first) || /^(\$env:|&\s|\.\\)/.test(code) || /\.ps1$/i.test(first)) return 'pwsh'
  return PROGRAMS.has(first) || more.extra.has(first) ? 'pwsh' : null
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Base64 of the bytes given (no Node or DOM in a mod). */
function base64(bytes: number[]): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const [a = 0, b = 0, c = 0] = [bytes[i], bytes[i + 1], bytes[i + 2]]
    const n = (a << 16) | (b << 8) | c
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63]! : '='
    out += i + 2 < bytes.length ? B64[n & 63]! : '='
  }
  return out
}

const utf8 = (s: string) => {
  const out: number[] = []
  for (const ch of s) {
    const cp = ch.codePointAt(0)!
    if (cp < 0x80) out.push(cp)
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63))
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
  }
  return out
}

const base64url = (code: string) => base64(utf8(code)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** What the Copy Code editor extension leaves in `<home>/.copy-code/bridge.json`: the secret its links must carry,
 * the link scheme of the editor it runs in (`vscode`, `vscodium`, `cursor`, ...), and the extension's own id, which
 * its links are addressed to. */
export type Bridge = { token: string; scheme: string; id: string }

// The id of extension 1.0.0, which wrote no id.
const FIRST_ID = 'r-spring.copy-code'

/** The bridge file's content, or null when it is not one. The values go into a link unescaped, so each is held to
 * characters that need no escaping. */
export function parseBridge(text: string): Bridge | null {
  try {
    const { token, scheme, id = FIRST_ID } = JSON.parse(text) as Partial<Bridge>
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) return null
    if (typeof scheme !== 'string' || !/^[a-z][a-z0-9.+-]{0,40}$/.test(scheme)) return null
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,60}\.[a-z0-9][a-z0-9-]{0,60}$/.test(id)) return null
    return { token, scheme, id }
  } catch {
    return null
  }
}

/** The link the Copy Code editor extension answers: it types the command into the window's own terminal, started in
 * the workspace folder. A destructive command is typed and waits for Enter. The command travels base64url-encoded,
 * so no quoting can change it, and the extension runs nothing from a link without its token. */
export function bridgeUri(code: string, shell: Shell, bridge: Bridge): string {
  const confirm = DESTRUCTIVE.test(code) ? '&confirm=1' : ''
  return `${bridge.scheme}://${bridge.id}/run?shell=${shell}&cmd=${base64url(code)}${confirm}&token=${bridge.token}`
}

export type Platform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'

const POWERSHELLS = ['pwsh', 'powershell']
const powershell = (command: string) =>
  POWERSHELLS.map(exe => [exe, '-NoProfile', '-NonInteractive', '-Command', command])

/** The commands that hand a link to the operating system, which gives it to the editor window last in focus. Tried
 * in order until one works. */
export function openUriArgvs(uri: string, platform: Platform): string[][] {
  if (platform === 'windows') return powershell(`Start-Process '${uri}'`)
  if (platform === 'macos') return [['open', uri]]
  return [['xdg-open', uri]]
}

// Where the surface has no clipboard path, the operating system's own tool reads the text from stdin.
const SET_CLIPBOARD =
  '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())'

/** The clipboard commands of the operating system, tried in order until one works. */
export function clipboardArgvs(platform: Platform): string[][] {
  if (platform === 'windows') return powershell(SET_CLIPBOARD)
  if (platform === 'macos') return [['pbcopy']]
  return [['wl-copy'], ['xclip', '-selection', 'clipboard']]
}

const short = (code: string, n: number) => (code.length > n ? `${code.slice(0, n - 3)}…` : code)

const BRIDGE_TTL_MS = 60_000
let platform: Platform | undefined
let bridge: { readAt: number; value: Bridge | null } | undefined

export const register: Register = (on, options) => {
  const more: Programs = { extra: names(options.extraPrograms), bash: names(options.bashPrograms) }

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const codes = e.props.isSummary ? [] : spans(e.props.text)
    if (codes.length === 0) return next(e)

    const drawn = await next(e)
    const { Box, Button } = $.ui.resolve(e)

    platform ??= (await $.session.info()).platform ?? 'unknown'
    const os = platform

    /** Runs the first of the commands that starts and exits cleanly. */
    const runFirst = async (argvs: string[][], init: { stdin?: string; timeoutMs: number }) => {
      for (const argv of argvs) {
        try {
          if ((await $.process.run(argv, init)).exitCode === 0) return true
        } catch {
          // not installed here: try the next one
        }
      }
      return false
    }

    /** The editor extension's bridge file, read again once a minute; null while the extension is not installed. */
    const loadBridge = async () => {
      if (bridge && Date.now() - bridge.readAt < BRIDGE_TTL_MS) return bridge.value
      let value: Bridge | null = null
      try {
        const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
        if (home) value = parseBridge(await $.fs.read(`${home}/.copy-code/bridge.json`))
      } catch {
        // no file: the extension is not installed
      }
      bridge = { readAt: Date.now(), value }
      return value
    }

    const copy = async (text: string, surface: typeof e.surface) => {
      const result = await $.ui.copy({ text, surface })
      const isCopied = result.isCopied || (await runFirst(clipboardArgvs(os), { stdin: text, timeoutMs: 10000 }))
      $.ui.toast(isCopied ? `Copied: ${short(text, 60)}` : 'Copy Code could not reach the clipboard')
    }

    const run = async (code: string, shell: Shell, link: Bridge) => {
      const isSent = await runFirst(openUriArgvs(bridgeUri(code, shell, link), os), { timeoutMs: 15000 })
      $.ui.toast(isSent ? `Sent to the editor's terminal: ${short(code, 50)}` : 'Copy Code could not open the editor')
    }

    // Run buttons need the editor extension, which only reaches a terminal on this computer.
    const link = codes.some(code => shellOf(code, more)) ? await loadBridge() : null

    return (
      <Box flexDirection="column">
        {drawn}
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {codes.flatMap((code, i) => {
            const windowsShell = shellOf(code, more)
            const shell: Shell | null = windowsShell && (os === 'windows' ? windowsShell : 'default')
            const copyButton = (
              <Button key={`copy:${i}`} label={`⧉ ${short(code, 48)}`} onPress={press => copy(code, press.surface)} />
            )
            if (!shell || !link) return [copyButton]
            const label = shell === 'bash' ? '▶ bash' : shell === 'pwsh' ? '▶ pwsh' : '▶ run'
            return [copyButton, <Button key={`run:${i}`} label={label} onPress={() => run(code, shell, link)} />]
          })}
        </Box>
      </Box>
    )
  })
}
