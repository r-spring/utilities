"""Launch an isolated native Windows VS Code extension test from WSL."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time

parser = argparse.ArgumentParser()
parser.add_argument('--live', action='store_true')
parser.add_argument('--portable', action='store_true')
parser.add_argument('--code', help='WSL path to Code.exe; default is the per-user Windows install')
parser.add_argument('--workspace', help='Windows folder to open for --live; it should have saved Codex chats')
args = parser.parse_args()
if args.live and not args.workspace:
    parser.error('--live needs --workspace, a Windows folder that has saved Codex chats')
root = Path(__file__).resolve().parents[1]
artifacts = root / '.test-artifacts'
artifacts.mkdir(exist_ok=True)


def win(p):
    return subprocess.check_output(['wslpath', '-w', str(p)], text=True).strip()


def windows_folder(variable):
    """A Windows environment folder, such as LOCALAPPDATA, as a WSL path."""
    value = subprocess.check_output(['cmd.exe', '/c', 'echo', f'%{variable}%'], text=True,
                                    stderr=subprocess.DEVNULL, cwd='/mnt/c').strip()
    return Path(subprocess.check_output(['wslpath', '-u', value], text=True).strip())


profile = artifacts / ('live-profile' if args.live else 'fixture-profile')
(profile / 'User').mkdir(parents=True, exist_ok=True)
settings = {'security.workspace.trust.enabled': False, 'workbench.startupEditor': 'none',
            'window.restoreWindows': 'none', 'update.mode': 'none', 'extensions.autoUpdate': False,
            'codexChats.refreshSeconds': 0, 'chatgpt.runCodexInWindowsSubsystemForLinux': args.live}
if not args.live:
    home = artifacts / 'codex-home'
    (home / 'sessions').mkdir(parents=True, exist_ok=True)
    titles = []
    for number, name in enumerate(['Alpha', 'Beta', 'Child'], 1):
        folder = artifacts / ('Alpha' if name == 'Child' else name)
        folder.mkdir(exist_ok=True)
        ident = f'00000000-0000-4000-8000-{number:012d}'
        row = {'id': ident, 'cwd': win(folder), 'source': 'vscode' if name != 'Child' else {'subagent': {}},
               'timestamp': '2026-10-13T12:00:00Z'}
        (home / 'sessions' / f'rollout-{ident}.jsonl').write_text(json.dumps({'type': 'session_meta', 'payload': row}) + '\n')
        titles.append({'id': ident, 'thread_name': name + ' chat'})
    (home / 'session_index.jsonl').write_text(''.join(json.dumps(t) + '\n' for t in titles))
    settings['codexChats.codexHome'] = win(home)
    folders = [{'path': win(artifacts / 'Alpha'), 'name': 'Alpha'}]
else:
    folders = [{'path': args.workspace}]
(profile / 'User' / 'settings.json').write_text(json.dumps(settings))
workspace = artifacts / ('live.code-workspace' if args.live else 'fixture.code-workspace')
workspace.write_text(json.dumps({'folders': folders, 'settings': {}}))
if args.portable:
    code = artifacts / 'vscode-portable/Code.exe'
elif args.code:
    code = Path(args.code)
else:
    code = windows_folder('LOCALAPPDATA') / 'Programs/Microsoft VS Code/Code.exe'
if not code.exists():
    raise SystemExit(f'No VS Code at {code}. Pass --code, or use --portable with an official portable '
                     'Windows VS Code archive in .test-artifacts/vscode-portable.')
command = [str(code), win(workspace), '--user-data-dir=' + win(profile),
           '--extensionDevelopmentPath=' + win(root), '--extensionTestsPath=' + win(root / 'test/integration/run.js'),
           '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--new-window']
if args.live:
    # Include only the official extension and this development extension, avoiding unrelated startup work.
    extensions = artifacts / 'live-extensions'
    extensions.mkdir(exist_ok=True)
    installed = windows_folder('USERPROFILE') / '.vscode/extensions'
    import shutil
    for source in installed.glob('openai.chatgpt-*-win32-x64'):
        target = extensions / source.name
        if not target.exists():
            quote = lambda value: "'" + value.replace("'", "''") + "'"
            command_text = 'New-Item -ItemType Junction -Path ' + quote(win(target)) + ' -Target ' + quote(win(source)) + ' | Out-Null'
            subprocess.run(['/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', '-NoProfile', '-Command', command_text], check=True)
    command.append('--extensions-dir=' + win(extensions))
else:
    extensions = artifacts / 'empty-extensions'
    extensions.mkdir(exist_ok=True)
    command.append('--extensions-dir=' + win(extensions))
env = os.environ.copy()
env.pop('ELECTRON_RUN_AS_NODE', None)
env.pop('VSCODE_IPC_HOOK_CLI', None)
# Use VS Code's supported native CLI entrypoint, which sets up the GUI environment.
cli_paths = list(code.parent.glob('*/resources/app/out/cli.js'))
cli = max(cli_paths, key=lambda p: p.stat().st_mtime) if cli_paths else code.parent / 'resources/app/out/cli.js'
env['ELECTRON_RUN_AS_NODE'] = '1'
env['WSLENV'] = 'ELECTRON_RUN_AS_NODE/w:' + env.get('WSLENV', '')
command = [str(code), win(cli), *command[1:], '--wait', '--disable-gpu', '--verbose']
result_path = artifacts / ('live-result.json' if args.live else 'integration-result.json')
result_path.unlink(missing_ok=True)
log = artifacts / ('live-host.log' if args.live else 'fixture-host.log')
with log.open('w') as output:
    process = subprocess.Popen(command, env=env, stdout=output, stderr=subprocess.STDOUT)
    deadline = time.monotonic() + 120
    while not result_path.exists() and time.monotonic() < deadline:
        time.sleep(1)
    if not result_path.exists():
        process.terminate()
        raise SystemExit('No integration report. Inspect ' + str(log))
    report = json.loads(result_path.read_text())
    print(json.dumps(report, indent=2))
    try:
        process.wait(timeout=20)
    except subprocess.TimeoutExpired:
        process.terminate()
    raise SystemExit(0 if report.get('success') else 1)
