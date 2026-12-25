'use strict';
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
async function discoverHome({ override = '', useWsl = false } = {}) {
  if (override) {
    const home = override.replace(/^~(?=$|[/\\])/, os.homedir());
    if (!path.isAbsolute(home)) throw new Error('Codex Home must be an absolute path.');
    const match = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)\\/i.exec(home);
    return { home, distro: match?.[1] || process.env.WSL_DISTRO_NAME || '' };
  }
  if (process.platform === 'win32' && useWsl) {
    // Same default-distribution/login-shell lookup as the installed Codex extension.
    // Fixed shell text only; no chat, workspace or configurable text is interpolated.
    const { stdout } = await run('wsl.exe', ['--exec', '/usr/bin/env', 'bash', '-lc', 'printf "\\n__ORGANIZER_HOME__%s\\n" "${CODEX_HOME:-$HOME/.codex}"'], { timeout: 15000, windowsHide: true, maxBuffer: 65536 });
    const linuxHome = stdout.split('\n').find(l => l.startsWith('__ORGANIZER_HOME__'))?.slice(18).trim();
    if (!linuxHome?.startsWith('/')) throw new Error('Could not resolve the WSL Codex home. Set Codex Chats: Codex Home explicitly.');
    const converted = await run('wsl.exe', ['--exec', 'wslpath', '-w', linuxHome], { timeout: 10000, windowsHide: true });
    const home = converted.stdout.trim();
    const distro = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)/i.exec(home)?.[1] || '';
    if (!path.isAbsolute(home)) throw new Error('WSL returned an invalid Codex home.');
    return { home, distro };
  }
  return { home: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), distro: process.env.WSL_DISTRO_NAME || '' };
}
function localFolder(cwd, distro) {
  if (process.platform === 'win32' && cwd.startsWith('/')) {
    const mount = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(cwd);
    if (mount) return `${mount[1].toUpperCase()}:\\${(mount[2] || '').replace(/\//g, '\\')}`;
    if (distro) return `\\\\wsl.localhost\\${distro}${cwd.replace(/\//g, '\\')}`;
  }
  if (process.platform !== 'win32' && /^[a-z]:[/\\]/i.test(cwd)) return `/mnt/${cwd[0].toLowerCase()}/${cwd.slice(3).replace(/\\/g, '/')}`;
  return cwd;
}
module.exports = { discoverHome, localFolder };
