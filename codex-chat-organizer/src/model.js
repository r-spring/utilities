'use strict';
const crypto = require('node:crypto');

// Windows drive paths and their WSL mount are aliases. Linux paths keep case.
function pathKey(value, distro = '') {
  if (!value) return '';
  let s = value;
  const unc = /^[/\\]{2}(?:wsl\$|wsl\.localhost)[/\\]([^/\\]+)(.*)$/i.exec(s);
  if (unc) return pathKey(unc[2].replace(/\\/g, '/') || '/', unc[1]);
  const mount = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(s);
  if (mount) s = `${mount[1]}:/${mount[2] || ''}`;
  if (/^[a-z]:[/\\]/i.test(s)) return 'win:' + s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (/^[/\\]{2}/.test(s)) return 'unc:' + s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return (distro ? `wsl:${distro.toLowerCase()}:` : 'posix:') + (s.replace(/\/+$/, '') || '/');
}
function isWithin(candidate, root, distro = '') {
  const c = pathKey(candidate, distro), r = pathKey(root, distro);
  return Boolean(c && r && (c === r || c.startsWith(r.endsWith('/') ? r : r + '/')));
}
function leaf(value) {
  const windows = /^[a-z]:|^[/\\]{2}/i.test(value);
  return (windows ? value.replace(/\\/g, '/') : value).replace(/\/+$/, '').split('/').pop() || value;
}
function cleanTitle(value) { return String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180); }
function isIde(chat) { return chat.source === 'vscode' || chat.originator === 'codex_vscode'; }
function isAgent(chat) {
  return typeof chat.source === 'object' || /subagent/i.test(chat.source || '') || (chat.agentPath && chat.agentPath !== '/root');
}
function storageKey(home, id) { return crypto.createHash('sha256').update(home).digest('hex').slice(0, 16) + ':' + id; }
function groupsFor(chats, { roots = [], distro = '', scope = 'workspace', query = '', otherSources = false, archived = false, metadata = {} } = {}) {
  const groups = new Map();
  const needle = query.trim().toLowerCase();
  for (const chat of chats) {
    if (isAgent(chat) || (!otherSources && !isIde(chat)) || (!archived && chat.archived)) continue;
    const workspace = roots.filter(r => isWithin(chat.cwd, r.path, distro)).sort((a,b) => b.path.length - a.path.length)[0];
    if (scope === 'workspace' && !workspace) continue;
    const local = metadata[chat.key] || {};
    const title = cleanTitle(local.alias || chat.title) || `Chat ${chat.id.slice(0, 8)}`;
    if (needle && ![title, chat.cwd, chat.branch, chat.id].some(v => String(v || '').toLowerCase().includes(needle))) continue;
    const project = workspace?.path || chat.cwd || '(Unknown folder)';
    const key = pathKey(project, distro);
    if (!groups.has(key)) groups.set(key, { kind: 'project', key, path: project, label: workspace?.name || leaf(project), current: Boolean(workspace), chats: [] });
    groups.get(key).chats.push({ ...chat, kind: 'chat', title, pinned: Boolean(local.pinned), alias: local.alias });
  }
  for (const group of groups.values()) group.chats.sort((a,b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return [...groups.values()].sort((a,b) => Number(b.current) - Number(a.current) || a.label.localeCompare(b.label) || a.path.localeCompare(b.path));
}
function conversationRoute(id) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) throw new Error('Invalid Codex conversation ID.');
  return `/local/${id}`;
}
// The official extension declares its conversation editor in its manifest. Reading that is
// cheaper than scanning its bundle and still fails clearly when a release drops the editor.
const CONVERSATION_EDITOR = 'chatgpt.conversationEditor', CONVERSATION_SCHEME = 'openai-codex';
function hasConversationEditor(manifest) {
  const editors = manifest?.contributes?.customEditors;
  return Array.isArray(editors) && editors.some(editor => editor?.viewType === CONVERSATION_EDITOR &&
    Array.isArray(editor.selector) && editor.selector.some(s => String(s?.filenamePattern || '').startsWith(CONVERSATION_SCHEME + ':')));
}
module.exports = { pathKey, isWithin, leaf, cleanTitle, isIde, isAgent, storageKey, groupsFor, conversationRoute, hasConversationEditor, CONVERSATION_EDITOR, CONVERSATION_SCHEME };
