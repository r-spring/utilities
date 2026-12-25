/* global acquireVsCodeApi, document, window */
// Draws the "Decompilator Tools" page and reports clicks. Everything it shows arrives ready-made from
// the extension (src/core/toolchain/setupView.ts); nothing is decided, downloaded or run here.
(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const byId = (id) => document.getElementById(id);
  const send = (type, key) => vscode.postMessage({ type, key });
  /** Which details are open, and how far the page is scrolled: kept while the tab is hidden. */
  const saved = { open: [], y: 0, ...vscode.getState() };
  let drawn = false;

  /** An element with properties and children. Strings become text, never HTML. */
  function el(tag, props, ...children) {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...children);
    return e;
  }

  /** Changes text only when it differs, so that a selection survives. */
  function say(e, text) {
    if (e.textContent !== text) e.textContent = text;
  }

  /** Keeps one part per item, so that focus and open details survive an update. */
  function draw(parent, items, keyOf, make) {
    const before = parent.parts ?? new Map();
    const after = new Map();
    items.forEach((item, i) => {
      const key = keyOf(item);
      const part = before.get(key) ?? make(item);
      after.set(key, part);
      part.update(item);
      if (parent.children[i] !== part.root) parent.insertBefore(part.root, parent.children[i] ?? null);
    });
    for (const [key, part] of before) if (!after.has(key)) part.root.remove();
    parent.parts = after;
  }

  function details(key, summary, body) {
    const e = el('details', { open: saved.open.includes(key) }, summary, body);
    e.addEventListener('toggle', () => {
      saved.open = saved.open.filter((k) => k !== key);
      if (e.open) saved.open.push(key);
      vscode.setState(saved);
    });
    return e;
  }

  /** The first line of a pack or a tool: a tick box, or a mark when there is nothing left to choose. */
  function head(message, key) {
    const box = el('input', { type: 'checkbox' });
    box.addEventListener('change', () => send(message, key));
    const mark = el('span', { className: 'mark' });
    const name = el('span', { className: 'name' });
    const files = el('span', { className: 'files' });
    const badge = el('span', { className: 'badge' });
    return {
      root: el('label', { className: 'head' }, box, mark, name, files, badge),
      update(v, title, ticked, some) {
        box.hidden = !v.tickable;
        box.checked = ticked;
        box.indeterminate = some;
        mark.hidden = v.tickable;
        say(mark, v.look === 'ready' ? '✓' : v.look === 'get' ? '+' : '');
        say(name, title);
        say(files, v.files ?? '');
        say(badge, v.badge);
      },
    };
  }

  function makeTool(tool) {
    const top = head('tick', tool.key);
    const does = el('p');
    const facts = el('dl');
    const actions = el('div', { className: 'actions' });
    const bar = el('progress', { max: 100 });
    const root = el('div', {}, top.root, bar, el('div', { className: 'about' }, does, facts, actions));
    return {
      root,
      update(t) {
        root.className = t.look;
        top.update(t, t.name, t.ticked, false);
        bar.hidden = t.look !== 'busy';
        bar.value = t.percent ?? 0;
        say(does, t.does);
        const shown = JSON.stringify([t.facts, t.actions]);
        if (root.shown === shown) return;
        root.shown = shown;
        facts.replaceChildren(
          ...t.facts.flatMap((f) => [
            el('dt', {}, f.label),
            el('dd', f.label === 'Problem' ? { className: 'problem' } : {}, f.link ? el('a', { href: f.link }, f.text) : f.code ? el('code', {}, f.text) : f.text),
          ]),
        );
        actions.replaceChildren(
          ...t.actions.map((a) => {
            const b = el('button', { type: 'button', className: 'link' }, a.label);
            b.setAttribute('aria-label', `${a.label}: ${t.name}`);
            b.addEventListener('click', () => send(a.id, t.key));
            return b;
          }),
        );
      },
    };
  }

  function makePack(pack) {
    const top = head('pack', pack.id);
    const gives = el('span');
    const without = el('span');
    const missed = el('p', {}, el('b', {}, 'Without it: '), without);
    const problems = el('div', { className: 'problem' });
    const names = el('summary');
    const tools = el('div', { className: 'tools' });
    const root = el(
      'section',
      {},
      top.root,
      el('div', { className: 'about' }, el('p', {}, el('b', {}, 'You get: '), gives), missed, problems, details(`pack:${pack.id}`, names, tools)),
    );
    return {
      root,
      update(p) {
        root.className = `pack ${p.look}${p.tick === 'none' ? '' : ' ticked'}`;
        top.update(p, p.title, p.tick === 'all', p.tick === 'some');
        missed.hidden = p.look === 'ready';
        say(gives, p.gives);
        say(without, p.without);
        problems.replaceChildren(...p.problems.map((text) => el('p', {}, text)));
        say(names, p.names);
        draw(tools, p.tools, (t) => t.key, makeTool);
      },
    };
  }

  /** A tool that stands alone, with its details folded away. */
  function makeRuntime(tool) {
    const part = makeTool(tool);
    const about = part.root.querySelector('.about');
    const [does, facts, actions] = about.children;
    about.replaceChildren(does, details(`tool:${tool.key}`, el('summary', {}, 'Details'), el('div', {}, facts, actions)));
    return {
      root: el('div', { className: 'alone' }, part.root),
      update: part.update,
    };
  }

  function makeQuick(choice) {
    const root = el('button', { type: 'button' });
    root.dataset.quick = choice.id;
    root.addEventListener('click', () => send('quick', choice.id));
    return {
      root,
      update(q) {
        say(root, q.label);
        root.disabled = !q.enabled;
        root.setAttribute('aria-pressed', String(q.on));
      },
    };
  }

  function show(v) {
    draw(byId('quick'), v.quick, (q) => q.id, makeQuick);
    say(byId('notice'), v.notice);
    byId('notice').hidden = v.notice === '';
    draw(byId('recommended'), v.packs.filter((p) => p.recommended), (p) => p.id, makePack);
    draw(byId('more'), v.packs.filter((p) => !p.recommended), (p) => p.id, makePack);
    draw(byId('runtimes'), v.runtimes, (t) => t.key, makeRuntime);
    byId('page').classList.toggle('checking', v.checking);
    byId('ask').checked = !v.autoDownload;
    byId('auto').checked = v.autoDownload;
    say(byId('folder'), v.folder);
    say(byId('ondisk'), v.onDisk);
    byId('removeAll').hidden = v.onDisk === '' || v.bar.busy;

    say(byId('headline'), v.bar.headline);
    const lines = byId('lines');
    if (lines.shown !== v.bar.lines.join('\n')) {
      lines.shown = v.bar.lines.join('\n');
      lines.replaceChildren(...v.bar.lines.map((l) => el('div', {}, l)));
    }
    byId('allow').checked = v.allowRunning;
    byId('allowLabel').hidden = v.bar.busy || !v.bar.enabled;
    byId('progress').hidden = !v.bar.busy;
    byId('progress').value = v.bar.percent;
    const go = byId('go');
    say(go, v.bar.button);
    go.disabled = !v.bar.enabled;
    go.className = v.bar.busy || v.resume !== '' ? 'second' : 'first';
    go.hidden = v.resume !== '' && !v.bar.enabled;
    byId('resume').hidden = v.resume === '';
    say(byId('resume'), v.resume);
    byId('bar').hidden = false;
  }

  byId('go').addEventListener('click', () => send(byId('progress').hidden ? 'install' : 'cancel'));
  byId('resume').addEventListener('click', () => send('resume'));
  byId('allow').addEventListener('change', () => send('allow'));
  byId('ask').addEventListener('change', () => send('auto', 'off'));
  byId('auto').addEventListener('change', () => send('auto', 'on'));
  byId('showFolder').addEventListener('click', () => send('showFolder'));
  byId('removeAll').addEventListener('click', () => send('removeAll'));
  byId('page').addEventListener('scroll', () => {
    saved.y = byId('page').scrollTop;
    vscode.setState(saved);
  });

  window.addEventListener('message', (event) => {
    if (event.data?.type !== 'view') return;
    show(event.data.view);
    if (!drawn && !event.data.view.checking) {
      drawn = true;
      byId('page').scrollTop = saved.y;
    }
    send('drawn');
  });
  send('ready');
})();
