import { expect, mock, test } from 'claude-code/testing'

import { bridgeUri, clipboardArgvs, names, openUriArgvs, parseBridge, shellOf, spans } from './register'

const BRIDGE = { token: 'abcdefghijklmnopqrstuvwxyz012345', scheme: 'vscode', id: 'r-spring.copy-code-buttons' }

test('commands are told apart from other gold text', async () => {
  expect(spans('Run `make build`, then `git status`; see `83932acee` and ```\nx\n```.')).toEqual([
    'make build',
    'git status',
    '83932acee',
  ])
  expect(shellOf('make build')).toBe('bash')
  expect(shellOf('./run.sh --fast')).toBe('bash')
  expect(shellOf('git status')).toBe('pwsh')
  expect(shellOf('Remove-Item -Recurse x')).toBe('pwsh')
  expect(shellOf('83932acee')).toBe(null)
  expect(shellOf('docs/ops/README.md')).toBe(null)
})

test('programs added in the options get a run button in the right terminal', async () => {
  const more = { extra: names('terraform, mytool'), bash: names('deploy-it') }
  expect(shellOf('mytool sync')).toBe(null)
  expect(shellOf('mytool sync', more)).toBe('pwsh')
  expect(shellOf('deploy-it now', more)).toBe('bash')
  expect([...names(undefined)]).toEqual([])
})

test('the bridge link carries the exact command, base64url, and the token', async () => {
  expect(bridgeUri('make build', 'bash', BRIDGE)).toBe(
    'vscode://r-spring.copy-code-buttons/run?shell=bash&cmd=bWFrZSBidWlsZA&token=abcdefghijklmnopqrstuvwxyz012345',
  )
  const uri = bridgeUri("git log -1; Write-Host 'ä'", 'pwsh', { ...BRIDGE, scheme: 'vscodium' })
  expect(/^vscodium:\/\/r-spring\.copy-code-buttons\/run\?shell=pwsh&cmd=[A-Za-z0-9_-]+&token=[A-Za-z0-9_-]+$/.test(uri)).toBe(true)
  expect(openUriArgvs(uri, 'windows')[0]?.at(-1)).toBe(`Start-Process '${uri}'`)
  expect(openUriArgvs(uri, 'macos')).toEqual([['open', uri]])
  expect(clipboardArgvs('linux')[0]).toEqual(['wl-copy'])
})

test('a destructive command is typed and waits for Enter', async () => {
  expect(bridgeUri('git reset --hard', 'pwsh', BRIDGE).includes('&confirm=1')).toBe(true)
  expect(bridgeUri('git status', 'pwsh', BRIDGE).includes('confirm')).toBe(false)
})

const REPLY = {
  plugin: 'copy-code',
  component: 'AssistantMessage',
  props: { text: 'Run `git status`, then read `notes.md`.', isFirstOfReply: true },
} as const

test('a reply gets a copy button per span and a run button per command, on every surface', async ($, on) => {
  const toasts: string[] = []
  const ran: (readonly string[])[] = []
  mock.env(on, { USERPROFILE: 'C:/Users/someone' })
  on('session.info', () => ({ value: { platform: 'windows' as const, transcriptPath: '' } }))
  on('fs.read', (_, e) => {
    expect(e.path.replace(/\\/g, '/')).toBe('C:/Users/someone/.copy-code/bridge.json')
    return { value: JSON.stringify(BRIDGE) }
  })
  on('ui.copy', () => ({ value: { isCopied: true as const } }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    ran.push(e.argv)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  for (const surface of ['terminal', 'desktop', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...REPLY, surface })
    await ui.press({ key: 'copy:1' })
    await ui.press({ key: 'run:0' })
    expect(await ui.find({ key: 'run:1' })).toBeUndefined()
    await ui.unmount()
  }

  expect(toasts.slice(0, 2)).toEqual(['Copied: notes.md', "Sent to the editor's terminal: git status"])
  expect(ran[0]?.at(-1)).toBe(`Start-Process '${bridgeUri('git status', 'pwsh', BRIDGE)}'`)
  expect(ran.length).toBe(3)
})

test('a bridge file that could change the link is refused', async () => {
  expect(parseBridge(JSON.stringify(BRIDGE))).toEqual(BRIDGE)
  expect(parseBridge(JSON.stringify({ ...BRIDGE, token: "x' ; calc" }))).toBe(null)
  expect(parseBridge(JSON.stringify({ ...BRIDGE, scheme: 'VS Code' }))).toBe(null)
  expect(parseBridge(JSON.stringify({ ...BRIDGE, id: 'evil.example/run?x' }))).toBe(null)
  // extension 1.0.0 wrote no id: its links go to its own
  expect(parseBridge(JSON.stringify({ token: BRIDGE.token, scheme: 'vscode' }))?.id).toBe('r-spring.copy-code')
  expect(parseBridge('not json')).toBe(null)
})
