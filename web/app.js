'use strict';
// ccdeck browser UI. The page is disposable: all sessions live in holder processes on the hosts.

const $ = (s, el = document) => el.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
  return el;
}
const enc = new TextEncoder();
const dec = new TextDecoder();
const basename = (p) => p.replace(/\/+$/, '').split('/').pop() || '/';
const dirname = (p) => { const s = p.replace(/\/+$/, ''); const i = s.lastIndexOf('/'); return i <= 0 ? '/' : s.slice(0, i); };
const joinp = (a, b) => (a.endsWith('/') ? a : a + '/') + b;
const shq = (p) => (/^[\w@%+=:,./~-]+$/.test(p) ? p : p.replace(/([^\w@%+=:,./~-])/g, '\\$1'));

// ------------------------------------------------------------------------- persisted UI state
const STORE_KEY = 'ccdeck.ui.v1';
const ui = Object.assign({
  terms: [], activeTerm: null, files: [], activeFile: null,
  explorer: { host: 'local', path: '' }, editorW: 50, sideW: 280, sessionsH: 45, collapsed: {},
}, JSON.parse(localStorage.getItem(STORE_KEY) || '{}'));
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    ui.terms = [...terms.values()].map((t) => ({ host: t.host, id: t.id }));
    ui.activeTerm = activeTerm ? activeTerm.key : null;
    ui.files = [...files.values()].map((f) => ({ host: f.host, path: f.path, preview: !!f.preview }));
    ui.activeFile = activeFile ? activeFile.key : null;
    workspaces();
    localStorage.setItem(STORE_KEY, JSON.stringify(ui));
  }, 200);
}

// ------------------------------------------------------------------------- toasts / modals / menus
function toast(msg, bad = false, ms = 4000) {
  const el = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
  return el;
}
function modal(title, fields, okLabel = 'OK') {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    const inputs = {};
    const close = (v) => { root.innerHTML = ''; document.removeEventListener('keydown', onKey, true); resolve(v); };
    const submit = () => { const out = {}; for (const [k, el] of Object.entries(inputs)) out[k] = el.type === 'checkbox' ? el.checked : el.value; close(out); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(null); } };
    document.addEventListener('keydown', onKey, true);
    const body = fields.map((f) => {
      if (f.type === 'text') return h('p', { class: 'dim' }, f.text);
      let el;
      if (f.type === 'check') {
        el = h('input', { type: 'checkbox', checked: !!f.value, style: 'width:auto' });
        inputs[f.key] = el;
        return [h('label', { class: 'check' }, el, ' ', f.label), f.hint ? h('div', { class: 'hint' }, f.hint) : null];
      }
      if (f.type === 'select') el = h('select', {}, f.options.map((o) => h('option', { value: o.value ?? o, selected: (o.value ?? o) === f.value }, o.label ?? o)));
      else el = h('input', { value: f.value ?? '', placeholder: f.placeholder || '', list: f.list ? 'dl-' + f.key : null, spellcheck: 'false' });
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      inputs[f.key] = el;
      const extra = [];
      if (f.type === 'dir') extra.push(dirBrowser(el, () => inputs[f.hostKey].value, inputs[f.hostKey]));
      if (f.list) extra.push(h('datalist', { id: 'dl-' + f.key }, f.list.map((v) => h('option', { value: v }))));
      if (f.chips) extra.push(h('div', { class: 'chips', style: 'margin-top:4px' }, f.chips.map((c) =>
        h('button', { type: 'button', onclick: () => { el.value = c.value; el.focus(); } }, c.label)))) ;
      return [h('label', {}, f.label), el, ...extra, f.hint ? h('div', { class: 'hint' }, f.hint) : null];
    });
    root.append(h('div', { class: 'modal', onclick: (e) => e.stopPropagation() },
      h('h3', {}, title), ...body.flat(),
      h('div', { class: 'row' },
        h('button', { onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary', onclick: submit }, okLabel))));
    root.onclick = () => close(null);
    const first = Object.values(inputs)[0];
    if (first) setTimeout(() => { first.focus(); first.select && first.select(); }, 0);
  });
}
// folder browser under a path input: click folders to walk, the input always holds the choice
function dirBrowser(input, getHost, hostSelect) {
  const crumbs = h('div', { class: 'db-crumbs' });
  const list = h('div', { class: 'db-list' });
  const box = h('div', { class: 'dirbrowser' }, crumbs, list);
  let seq = 0;
  async function load(path) {
    const my = ++seq;
    list.innerHTML = '';
    list.append(h('div', { class: 'dim db-msg' }, 'loading…'));
    try {
      await server.call({ t: 'connect', host: getHost() });
      const r = await server.rpc(getHost(), 'ls', { path: path || '~' });
      if (my !== seq) return;
      input.value = r.path;
      crumbs.innerHTML = '';
      const parts = r.path.split('/').filter(Boolean);
      crumbs.append(h('span', { class: 'db-crumb', onclick: () => load('/') }, '/'));
      parts.forEach((p, i) => crumbs.append(h('span', { class: 'db-crumb', onclick: () => load('/' + parts.slice(0, i + 1).join('/')) }, p), h('span', { class: 'dim' }, '/')));
      crumbs.append(h('span', { class: 'db-crumb dim', title: 'home', onclick: () => load('~') }, ' ⌂'));
      list.innerHTML = '';
      const dirs = r.items.filter((i) => i.dir);
      const showHidden = box.classList.contains('hidden-on');
      if (r.path !== '/') list.append(h('div', { class: 'db-item', onclick: () => load(dirname(r.path)) }, '↑ ..'));
      for (const d of dirs) {
        if (!showHidden && d.name.startsWith('.')) continue;
        list.append(h('div', { class: 'db-item', ondblclick: () => input.closest('.modal').querySelector('.primary').click(),
          onclick: () => load(joinp(r.path, d.name)) }, '📁 ' + d.name));
      }
      if (!dirs.length) list.append(h('div', { class: 'dim db-msg' }, 'no subfolders'));
    } catch (e) {
      if (my === seq) { list.innerHTML = ''; list.append(h('div', { class: 'db-msg', style: 'color:var(--bad)' }, e.message)); }
    }
  }
  const hid = h('label', { class: 'db-hidden' }, h('input', { type: 'checkbox', onchange: (e) => { box.classList.toggle('hidden-on', e.target.checked); load(input.value); } }), ' show hidden');
  box.append(hid);
  let t;
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { if (input.value.endsWith('/')) load(input.value); }, 300); });
  input.addEventListener('blur', () => setTimeout(() => load(input.value), 150));
  if (hostSelect) hostSelect.addEventListener('change', () => load('~'));
  setTimeout(() => load(input.value), 0);
  return box;
}
const confirmBox = async (msg, ok = 'Yes') => (await modal(msg, [], ok)) !== null;
function ctxmenu(e, items) {
  e.preventDefault();
  const m = $('#ctxmenu');
  m.innerHTML = '';
  for (const it of items) m.append(it === '-' ? h('hr') : h('div', { onclick: () => { m.hidden = true; it[1](); } }, it[0]));
  m.hidden = false;
  m.style.left = Math.min(e.clientX, innerWidth - 200) + 'px';
  m.style.top = Math.min(e.clientY, innerHeight - m.offsetHeight - 10) + 'px';
}
document.addEventListener('click', () => { $('#ctxmenu').hidden = true; });

// ------------------------------------------------------------------------- clipboard
const IS_MAC = /Mac/.test(navigator.platform || navigator.userAgent);
async function copyText(text) {
  if (!text) return;
  try { await navigator.clipboard.writeText(text); }
  catch {
    // no clipboard permission without a click: fall back to a hidden textarea + execCommand
    const ta = h('textarea', { style: 'position:fixed;left:-9999px' }); ta.value = text;
    const prev = document.activeElement; document.body.append(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); prev?.focus();
    if (!ok) return toast('Copy failed: the browser blocked clipboard access', true);
  }
  toast(`Copied ${text.length > 60 ? text.length + ' characters' : '"' + text.replace(/\s+/g, ' ').trim() + '"'}`, false, 1500);
}
async function pasteInto(t) {
  try {
    const items = await navigator.clipboard.read().catch(() => null);
    const img = items && items.find((it) => it.types.some((x) => x.startsWith('image/')));
    if (img) {
      const type = img.types.find((x) => x.startsWith('image/'));
      const blob = await img.getType(type);
      return t.sendFiles([new File([blob], 'pasted.' + type.split('/')[1], { type })]);
    }
    t.term.paste(await navigator.clipboard.readText());
  } catch (e) { toast('Paste failed: ' + e.message + ' (Ctrl+V works too)', true); }
  t.term.focus();
}
function screenText(term) {
  const b = term.buffer.active, out = [];
  for (let y = 0; y < term.rows; y++) out.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? '');
  return out.join('\n').replace(/\n+$/, '');
}

// ------------------------------------------------------------------------- opening paths & links
// Paths Claude prints (scratchpad files, screenshots...) live on the session's host:
// images/PDF/HTML/video open in an in-app viewer, text in the editor, folders in the explorer.
const VIEW_EXT = {
  image: /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i, pdf: /\.pdf$/i, html: /\.html?$/i, video: /\.(mp4|webm|mov|m4v)$/i, audio: /\.(mp3|wav|ogg|m4a|flac)$/i,
};
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon',
  avif: 'image/avif', svg: 'image/svg+xml', pdf: 'application/pdf', html: 'text/html', htm: 'text/html', mp4: 'video/mp4', webm: 'video/webm',
  mov: 'video/quicktime', m4v: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac' };
const viewKind = (p) => Object.keys(VIEW_EXT).find((k) => VIEW_EXT[k].test(p)) || null;

function openUri(host, uri) {
  if (/^file:/i.test(uri)) {
    try { const u = new URL(uri); return openPath(host, decodeURIComponent(u.pathname)); } catch { return; }
  }
  if (/^https?:/i.test(uri)) return window.open(uri, '_blank', 'noopener');
}
async function openPath(host, p, line) {
  let st;
  try { await server.call({ t: 'connect', host }); st = await server.rpc(host, 'stat', { path: p }); }
  catch (e) { return toast(e.message, true); }
  if (!st.exists) return toast(`Not found on ${host}: ${p}`, true);
  if (st.dir) return setExplorer(host, st.path);
  const kind = viewKind(st.path);
  if (!kind) {
    await openFile(host, st.path);
    if (line && editor && files.get(host + ':' + st.path)) { editor.revealLineInCenter(line); editor.setPosition({ lineNumber: line, column: 1 }); }
    return;
  }
  return viewFile(host, st.path, kind, st.size);
}
let viewerUrl = null;
async function viewFile(host, p, kind, size) {
  closeViewer(false);
  const body = h('div', { class: 'vw-body' }, h('div', { class: 'dim' }, `loading ${basename(p)}${size ? ' (' + fmtSize(size) + ')' : ''}…`));
  const info = h('span', { class: 'vw-host' }, `${host} · ${dirname(p)}`);
  const dl = h('button', {}, 'Download');
  const bar = h('div', { class: 'vw-bar' },
    h('span', { class: 'vw-name', title: `${host}:${p}` }, basename(p)), info,
    h('span', { class: 'spacer' }),
    kind === 'html' || /\.svg$/i.test(p) ? h('button', { onclick: () => { closeViewer(); openFile(host, p); } }, 'Open in editor') : null,
    h('button', { onclick: () => { const t = activeTerm; closeViewer(); if (t) t.term.paste(shq(p) + ' '); } }, 'Paste path'),
    h('button', { onclick: () => copyText(p) }, 'Copy path'),
    dl,
    h('button', { onclick: () => { closeViewer(); setExplorer(host, dirname(p)); } }, 'Show in explorer'),
    h('button', { title: 'Close (Esc)', onclick: () => closeViewer() }, '✕'));
  const root = h('div', { id: 'viewer', onclick: (e) => { if (e.target.id === 'viewer') closeViewer(); } }, h('div', { class: 'vw-win' }, bar, body));
  document.body.append(root);
  let r;
  try { r = await server.rpc(host, 'readb64', { path: p }); }
  catch (e) { body.innerHTML = ''; return body.append(h('div', { class: 'bad' }, e.message)); }
  if (!document.body.contains(root)) return;
  const bytes = Uint8Array.from(atob(r.b64), (c) => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: MIME_BY_EXT[p.split('.').pop().toLowerCase()] || 'application/octet-stream' });
  viewerUrl = URL.createObjectURL(blob);
  dl.onclick = () => { const a = h('a', { href: viewerUrl, download: basename(p) }); document.body.append(a); a.click(); a.remove(); };
  body.innerHTML = '';
  if (kind === 'image') {
    const img = h('img', { src: viewerUrl, class: 'fit', title: 'Click: actual size / fit to window' });
    img.onclick = () => img.classList.toggle('fit');
    img.onload = () => { info.textContent = `${host} · ${img.naturalWidth}×${img.naturalHeight} · ${fmtSize(r.size)} · ${dirname(p)}`; };
    body.append(img);
  } else if (kind === 'video') body.append(h('video', { src: viewerUrl, controls: true, autoplay: true }));
  else if (kind === 'audio') body.append(h('audio', { src: viewerUrl, controls: true, autoplay: true }));
  else if (kind === 'pdf') body.append(h('iframe', { src: viewerUrl }));
  // HTML runs sandboxed: scripts yes, but no access to ccdeck's origin (cookie / sessions)
  else if (kind === 'html') body.append(h('iframe', { src: viewerUrl, sandbox: 'allow-scripts allow-popups allow-forms allow-modals' }));
}
function closeViewer(refocus = true) {
  $('#viewer')?.remove();
  if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; }
  if (refocus) focusTerm();
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#viewer')) { e.preventDefault(); e.stopPropagation(); closeViewer(); } }, true);
function fmtSize(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }

// Clickable file paths in terminal output. Claude hard-wraps long paths onto the next
// (indented) line, so a path that runs to the right edge is joined with the next line.
const PATH_RE = /(^|[\s'"`(\[<:=])((?:~|\/)[\w.@%+=,~\/-]*\/[\w.@%+=,~\/-]*[\w\/])(?::(\d+))?/g;
const PATH_CONT_RE = /^(\s*)([\w.@%+=,~\/-]+)/;
function pathLinkProvider(term, getHost) {
  const text = (y) => term.buffer.active.getLine(y - 1)?.translateToString(true) ?? null; // y is 1-based
  const reachesEdge = (line, end) => end >= line.replace(/\s+$/, '').length && end >= term.cols - 4;
  function extend(segs, full) { // segs: [{y, x0 (0-based), x1 (exclusive)}]
    let { y, x1 } = segs[segs.length - 1];
    for (let i = 0; i < 4; i++) {
      const cur = text(y), nxt = text(y + 1);
      if (cur == null || nxt == null || !reachesEdge(cur, x1)) break;
      const m = nxt.match(PATH_CONT_RE);
      if (!m || !m[2]) break;
      segs.push({ y: y + 1, x0: m[1].length, x1: m[1].length + m[2].length });
      full += m[2]; y += 1; x1 = m[1].length + m[2].length;
    }
    return full;
  }
  function pathsStartingOn(y) {
    const t = text(y), out = [];
    if (t == null) return out;
    for (const m of t.matchAll(PATH_RE)) {
      const x0 = m.index + m[1].length;
      if (m[2].split('/').filter(Boolean).length < 2 && !m[2].startsWith('~/')) continue; // skip /slash-commands
      const segs = [{ y, x0, x1: x0 + m[2].length }];
      const full = m[3] ? m[2] : extend(segs, m[2]);
      out.push({ segs, full: full.replace(/[.,:;]+$/, ''), line: m[3] ? +m[3] : null });
    }
    return out;
  }
  return {
    provideLinks(y, cb) {
      const found = [];
      // paths that began on earlier lines and wrap onto this one
      for (let start = y - 1; start >= Math.max(1, y - 4); start--) {
        const t = text(start);
        if (t == null || t.replace(/\s+$/, '').length < term.cols - 4) break;
        for (const p of pathsStartingOn(start)) if (p.segs.some((s) => s.y === y)) found.push(p);
      }
      const taken = found.map((p) => p.segs.find((s) => s.y === y));
      for (const p of pathsStartingOn(y)) if (!taken.some((s) => p.segs[0].x0 >= s.x0 && p.segs[0].x0 < s.x1)) found.push(p);
      cb(found.map((p) => {
        const s = p.segs.find((x) => x.y === y);
        return {
          range: { start: { x: s.x0 + 1, y }, end: { x: s.x1, y } }, text: p.full,
          decorations: { underline: true, pointerCursor: true },
          activate: () => openPath(getHost(), p.full, p.line),
        };
      }));
    },
  };
}

// ------------------------------------------------------------------------- server connection
const server = {
  ws: null, seq: 0, pending: new Map(), up: false, backoff: 500, onOpen: [],
  connect() {
    const ws = new WebSocket(`ws://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.up = true; this.backoff = 500;
      setConn(true);
      for (const f of this.onOpen) f();
    };
    ws.onclose = () => {
      const wasUp = this.up;
      this.up = false;
      setConn(false);
      for (const [, p] of this.pending) p.reject(new Error('server connection lost'));
      this.pending.clear();
      for (const t of terms.values()) t.onServerLost(wasUp);
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 5000);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return onFrame(new Uint8Array(ev.data));
      const m = JSON.parse(ev.data);
      if (m.t === 'res') {
        const p = this.pending.get(m.id);
        if (p) { this.pending.delete(m.id); m.ok ? p.resolve(m.result) : p.reject(new Error(m.error)); }
      } else if (m.t === 'host') onHostStatus(m);
      else if (m.t === 'hostsChanged') refreshHosts();
      else if (m.t === 'version') showVersion(m);
    };
  },
  call(msg) {
    return new Promise((resolve, reject) => {
      if (!this.up) return reject(new Error('not connected to ccdeck server'));
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ ...msg, id }));
    });
  },
  rpc(host, op, args) { return this.call({ t: 'rpc', host, op, args }); },
  frame(t, att, payload) {
    if (!this.up) return;
    const buf = new Uint8Array(5 + payload.length);
    buf[0] = t.charCodeAt(0);
    new DataView(buf.buffer).setUint32(1, att);
    buf.set(payload, 5);
    this.ws.send(buf);
  },
};
function setConn(ok) {
  const el = $('#st-conn');
  el.className = ok ? 'ok' : 'bad';
  el.title = ok ? 'connected to local ccdeck server' : 'local ccdeck server unreachable — retrying';
  if (!ok) $('#st-msg').textContent = 'ccdeck server unreachable — retrying… (your sessions are safe on their hosts)';
  else $('#st-msg').textContent = '';
}

// ------------------------------------------------------------------------- hosts & sessions sidebar
const hosts = new Map(); // name -> {name, target, state, error, info, sessions: []}
let sshHosts = [];

async function refreshHosts() {
  const r = await server.call({ t: 'hosts' });
  sshHosts = r.sshHosts;
  const names = new Set(r.hosts.map((x) => x.name));
  for (const k of [...hosts.keys()]) if (!names.has(k)) hosts.delete(k);
  for (const x of r.hosts) hosts.set(x.name, Object.assign(hosts.get(x.name) || { sessions: [] }, x));
  // connect hosts we have open things on, plus any that aren't collapsed
  for (const x of hosts.values()) if (!ui.collapsed[x.name] && x.state === 'idle') connectHost(x.name);
  renderHosts();
  renderTree();
}
function connectHost(name) {
  return server.call({ t: 'connect', host: name }).then(() => listSessions(name)).catch(() => {});
}
function onHostStatus(m) {
  const x = hosts.get(m.name);
  if (!x) return;
  Object.assign(x, m);
  if (m.state === 'up') listSessions(m.name);
  renderHosts();
}
// Sessions whose holder vanished (host rebooted) are restarted automatically, once per
// page load: Claude comes back with --resume of the conversation it was showing.
const reviveTried = new Set();
async function reviveSessions(name, list, manual = false) {
  const ok = [];
  for (const s of list) {
    reviveTried.add(name + '/' + s.id);
    try { await server.rpc(name, 'revive', { id: s.id }); ok.push(s.name || s.id); }
    catch (e) { toast(`Couldn't resume ${s.name || s.id} on ${name}: ${e.message}`, true, 8000); }
  }
  if (ok.length) toast(`Resumed ${ok.length} session${ok.length > 1 ? 's' : ''} on ${name} after restart: ${ok.join(', ')}`, false, 6000);
  if (ok.length || manual) await listSessions(name);
}
async function listSessions(name) {
  const x = hosts.get(name);
  if (!x || x.state !== 'up') return;
  try {
    x.sessions = await server.rpc(name, 'list');
    const lost = x.sessions.filter((s) => s.state === 'lost' && !reviveTried.has(name + '/' + s.id));
    if (lost.length) return reviveSessions(name, lost);
    const ids = new Set(x.sessions.map((s) => name + '/' + s.id));
    for (const k of Object.keys(workspaces())) if (k.startsWith(name + '/') && !ids.has(k)) { delete ui.workspaces[k]; save(); }
    renderHosts();
    for (const t of terms.values()) if (t.host === name) {
      const s = x.sessions.find((s) => s.id === t.id);
      if (s) t.updateMeta(s);
      if (s && s.state === 'running' && t === activeTerm && t.state === 'dead') t.attach();
      if (!s && t.state === 'dead') { toast(`Session ${t.meta.name || t.id} no longer exists on ${name} — tab closed`); t.close(); }
    }
  } catch {}
}
setInterval(() => { for (const x of hosts.values()) if (x.state === 'up') listSessions(x.name); }, 3000);

function renderHosts() {
  const root = $('#hosts');
  root.innerHTML = '';
  for (const x of hosts.values()) {
    const collapsed = !!ui.collapsed[x.name];
    root.append(h('div', { class: 'host' },
      h('div', { class: 'host-head', onclick: () => { ui.collapsed[x.name] = !collapsed; save(); if (collapsed) connectHost(x.name); renderHosts(); },
        oncontextmenu: (e) => ctxmenu(e, [
          ['New session…', () => newSession(x.name)],
          ['Reconnect', () => server.call({ t: 'disconnectHost', host: x.name }).then(() => connectHost(x.name))],
          ['Add folder from this host…', () => addFolder(x.name, null)],
          '-', ['Remove host from list', async () => { if (await confirmBox(`Remove ${x.name} from the list? (sessions on it keep running)`, 'Remove')) server.call({ t: 'removeHost', name: x.name }); }],
        ]) },
        h('span', { class: 'tw dim' }, collapsed ? '▸' : '▾'),
        h('span', { class: 'dot ' + x.state, title: x.state }),
        h('span', { class: 'name' }, x.name, ' ', x.target !== x.name ? h('span', { class: 'tgt' }, x.target) : null),
        h('span', { class: 'btns' }, h('button', { title: 'New session', onclick: (e) => { e.stopPropagation(); newSession(x.name); } }, '＋'))),
      x.state === 'down' && x.error ? h('div', { class: 'err' }, x.error) : null,
      collapsed ? null : [
        ...x.sessions.map((s) => {
          const key = x.name + '/' + s.id;
          const t = terms.get(key);
          return h('div', {
            class: 'sess' + (t ? ' open' : '') + (activeTerm && activeTerm.key === key ? ' active' : ''),
            title: s.state === 'hidden'
              ? `Hidden: process ${s.holder_pid} is still running "${s.cmd}", but its ccdeck entry was deleted or replaced, so it can't be shown. Right-click › Stop to end it.`
              : `${s.cmd || 'terminal'}\n${s.cwd}\nid ${s.id} · ${s.state}${s.exit_code != null ? ' (exit ' + s.exit_code + ')' : ''}` +
                (s.conv_open ? `\n⚠ this Claude conversation is open in ${s.conv_open} processes: they all write to it` : ''),
            onclick: () => s.state === 'hidden' ? toast('That process can\'t be shown: right-click › Stop to end it', true) : openTerm(x.name, s.id, s),
            oncontextmenu: (e) => ctxmenu(e, sessMenu(x.name, s)),
            // drag to reorder; the order is saved on the host, so every window shows it
            draggable: s.state === 'hidden' ? null : 'true',
            ondragstart: (e) => { sessDrag = { host: x.name, id: s.id }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/x-ccdeck-sess', s.id); },
            ondragend: () => { sessDrag = null; clearDropMarks(); },
            ondragover: (e) => {
              if (!sessDrag || sessDrag.host !== x.name || sessDrag.id === s.id) return;
              e.preventDefault(); e.dataTransfer.dropEffect = 'move';
              const r = e.currentTarget.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
              clearDropMarks(); e.currentTarget.classList.add(after ? 'drop-after' : 'drop-before');
            },
            ondragleave: (e) => e.currentTarget.classList.remove('drop-before', 'drop-after'),
            ondrop: (e) => {
              if (!sessDrag || sessDrag.host !== x.name) return;
              e.preventDefault();
              const after = e.currentTarget.classList.contains('drop-after');
              clearDropMarks();
              moveSession(x.name, sessDrag.id, s.id, after);
              sessDrag = null;
            },
          },
            h('span', { class: 'dot ' + s.state }),
            h('span', { class: 'name' }, (s.conv_open ? '⚠ ' : '') + (s.state === 'hidden' ? `hidden · ${s.name || s.sid} (pid ${s.holder_pid})` : s.name || s.id)),
            h('span', { class: 'cmd' }, s.cmd || 'terminal'),
            h('span', { class: 'btns' },
              h('button', { title: 'Rename', onclick: (e) => { e.stopPropagation(); renameSession(x.name, s); } }, '✎'),
              h('button', { title: s.state === 'running' ? 'Kill session' : 'Remove', onclick: (e) => { e.stopPropagation(); killSession(x.name, s); } }, '✕')));
        }),
        x.state === 'up' ? h('div', { class: 'newsess' },
          h('span', { onclick: () => newSession(x.name), title: 'New Claude / Codex / terminal session (Ctrl+Shift+N)' }, '＋ new session'),
          h('span', { onclick: () => newSession(x.name, null, 'codex'), title: 'New Codex session' }, '＋ codex'),
          h('span', { onclick: () => newTerminal(x.name), title: 'Plain terminal in the current folder (Ctrl+Shift+`)' }, '＋ terminal')) : null,
      ]));
  }
}
let sessDrag = null;
const clearDropMarks = () => document.querySelectorAll('.sess.drop-before, .sess.drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));
// place session `id` before/after `target` (or shift it by `delta`), then save the order on the host
async function moveSession(host, id, target, after, delta) {
  const x = hosts.get(host);
  if (!x) return;
  const list = x.sessions.filter((s) => s.state !== 'hidden');
  const from = list.findIndex((s) => s.id === id);
  if (from < 0) return;
  const [m] = list.splice(from, 1);
  let to = delta != null ? Math.max(0, Math.min(list.length, from + delta)) : list.findIndex((s) => s.id === target) + (after ? 1 : 0);
  list.splice(to, 0, m);
  x.sessions = [...list, ...x.sessions.filter((s) => s.state === 'hidden')];
  renderHosts();
  try { await server.rpc(host, 'reorder', { ids: list.map((s) => s.id) }); }
  catch (e) { toast('Could not save the order: ' + e.message, true); listSessions(host); }
}
function sessMenu(host, s) {
  if (s.state === 'hidden') return [['Stop this process', () => killSession(host, s)]];
  return [
    ['Open', () => openTerm(host, s.id, s)],
    ['Rename…', () => renameSession(host, s)],
    ['Move up', () => moveSession(host, s.id, null, false, -1)],
    ['Move down', () => moveSession(host, s.id, null, false, 1)],
    ['Show folder in explorer', () => setExplorer(host, s.cwd)],
    ['New session here…', () => newSession(host, s.cwd)],
    ['New terminal here', () => newTerminal(host, s.cwd)],
    ...(s.state === 'lost' ? [[s.claude_session ? 'Resume (claude --resume)' : s.codex_session ? 'Resume (codex resume)' : 'Restart', () => reviveSessions(host, [s], true)]] : []),
    '-', [s.state === 'running' ? 'Kill session' : 'Remove', () => killSession(host, s)],
  ];
}
async function renameSession(host, s) {
  const r = await modal('Rename session', [{ key: 'name', label: 'Name', value: s.name }], 'Rename');
  if (!r) return;
  await server.rpc(host, 'rename', { id: s.id, name: r.name }).catch((e) => toast(e.message, true));
  listSessions(host);
}
async function killSession(host, s) {
  if ((s.state === 'running' || s.state === 'hidden') && !(await confirmBox(
    s.state === 'hidden' ? `Stop hidden process ${s.holder_pid} on ${host}? It is running "${s.cmd}". Anything it is doing stops.`
      : `Kill "${s.name}" on ${host}? The process will be terminated.`, 'Kill'))) return;
  const t = terms.get(host + '/' + s.id);
  if (t) t.close(false);
  await server.rpc(host, 'remove', { id: s.id }).catch((e) => toast(e.message, true));
  listSessions(host);
}

const CMD_CHIPS = [
  { label: 'claude', value: 'claude' },
  { label: 'claude --continue', value: 'claude --continue' },
  { label: 'claude --resume', value: 'claude --resume' },
  { label: 'codex', value: 'codex' },
  { label: 'codex resume --last', value: 'codex resume --last' },
  { label: 'terminal', value: '' },
];
const sq = (p) => "'" + p.replace(/'/g, "'\\''") + "'";
const isClaude = (cmd) => /^\s*claude(\s|$)/.test(cmd || '');
const isAgent = (cmd) => /^\s*(claude|codex)(\s|$)/.test(cmd || '');  // both take --add-dir
// workspace folders on `host` that Claude wouldn't already see from `cwd`
function extraDirs(host, cwd) {
  return workspace().filter((w) => w.host === host && !within(w.path, cwd) && !within(cwd, w.path)).map((w) => w.path);
}
function defaultTarget(host, cwd) {
  const loc = targetLoc();
  if (!host) host = activeTerm?.host || loc?.host || [...hosts.keys()][0];
  const x = hosts.get(host);
  if (!cwd) cwd = (loc && loc.host === host && loc.dir) || (activeTerm?.host === host && activeTerm.meta?.cwd) || x?.info?.home || '~';
  return { host, cwd };
}
// A plain terminal (login shell) in one click: in the given folder, else where you're working.
function newTerminal(host, cwd) {
  ({ host, cwd } = defaultTarget(host, cwd));
  if (!host) return toast('Add a host first', true);
  const base = cwd.replace(/\/+$/, '').split('/').pop() || cwd;
  return startSession({ host, cwd, cmd: '', name: 'terminal · ' + base, addDirs: false });
}
async function newSession(host, cwd, cmd = 'claude') {
  ({ host, cwd } = defaultTarget(host, cwd));
  const r = await modal('New session', [
    { key: 'host', label: 'Host', type: 'select', value: host, options: [...hosts.keys()] },
    { key: 'cwd', label: 'Working directory — click folders to browse', type: 'dir', hostKey: 'host', value: cwd },
    { key: 'cmd', label: 'Command', value: cmd, chips: CMD_CHIPS, hint: 'Empty = plain terminal (login shell). Runs in a login shell, so PATH/nvm from your rc files apply.' },
    { key: 'name', label: 'Name (optional)', value: '', placeholder: 'defaults to the folder name' },
    { key: 'addDirs', type: 'check', value: true, label: 'Give Claude / Codex access to the other workspace folders on this host',
      hint: 'Adds --add-dir for each workspace folder on the same host. Folders on other hosts can\'t be reached from this session.' },
  ], 'Start');
  if (!r) return;
  return startSession(r);
}
async function startSession(r) {
  const dirs = r.addDirs && isAgent(r.cmd) ? extraDirs(r.host, r.cwd) : [];
  if (dirs.length) r.cmd = r.cmd.trim() + ' --add-dir ' + dirs.map(sq).join(' ');
  try {
    const t0 = toast(`Starting on ${r.host}…`);
    await server.call({ t: 'connect', host: r.host });
    const s = await server.rpc(r.host, 'new', { cwd: r.cwd, cmd: r.cmd, name: r.name || null, cols: 120, rows: 36 });
    t0.remove();
    workspaces()[r.host + '/' + s.id] = [{ host: r.host, path: r.cwd.replace(/(.)\/+$/, '$1') },
      ...(r.addDirs ? extraDirs(r.host, r.cwd) : []).map((path) => ({ host: r.host, path }))];
    await listSessions(r.host);
    openTerm(r.host, s.id, s);
  } catch (e) { toast('New session failed: ' + e.message, true, 8000); }
}
async function addHost() {
  const r = await modal('Add host', [
    { key: 'target', label: 'SSH target (alias from ~/.ssh/config, or user@host)', list: sshHosts, value: '' },
    { key: 'name', label: 'Display name (optional)', value: '' },
    { type: 'text', text: 'Uses your system ssh (keys/agent/config). ccdeck installs a small Python script into ~/.ccdeck on first connect; python3 must exist on the host.' },
  ], 'Add');
  if (!r || !r.target) return;
  try { await server.call({ t: 'addHost', name: r.name || r.target, target: r.target }); }
  catch (e) { toast(e.message, true); }
}

// ------------------------------------------------------------------------- terminals
const terms = new Map(); // key -> TermTab
const byAtt = new Map(); // att -> TermTab
let attSeq = 0;
let activeTerm = null;

const XTERM_THEME = {
  background: '#141517', foreground: '#d4d6da', cursor: '#d97757', selectionBackground: '#3a4150',
  black: '#1e1f22', red: '#e06c6c', green: '#5fb878', yellow: '#d9a957', blue: '#6aa2e0', magenta: '#c678dd', cyan: '#56b6c2', white: '#d4d6da',
  brightBlack: '#5c6370', brightRed: '#ff7b7b', brightGreen: '#7fd99a', brightYellow: '#f0c674', brightBlue: '#8ab8f0', brightMagenta: '#d7a0f0', brightCyan: '#7fd0da', brightWhite: '#ffffff',
};

class TermTab {
  constructor(host, id, meta) {
    this.host = host; this.id = id; this.key = host + '/' + id;
    this.meta = meta || { name: id };
    this.att = 0; this.replaying = false; this.state = 'connecting';
    this.el = h('div', { class: 'term-wrap' });
    this.banner = h('div', { class: 'term-banner', hidden: true });
    this.el.append(this.banner);
    $('#terms').append(this.el);
    const term = this.term = new Terminal({
      fontFamily: getComputedStyle(document.body).getPropertyValue('--mono'), fontSize: 13, lineHeight: 1.1,
      scrollback: 20000, theme: XTERM_THEME, allowProposedApi: true, cursorBlink: true, macOptionIsMeta: true, macOptionClickForcesSelection: true,
      linkHandler: { allowNonHttpProtocols: true, activate: (e, uri) => openUri(this.host, uri) },
    });
    this.fit = new FitAddon.FitAddon();
    term.loadAddon(this.fit);
    term.loadAddon(new WebLinksAddon.WebLinksAddon((e, uri) => openUri(this.host, uri)));
    term.registerLinkProvider(pathLinkProvider(term, () => this.host));
    const uni = new Unicode11Addon.Unicode11Addon();
    term.loadAddon(uni);
    term.unicode.activeVersion = '11';
    term.open(this.el);
    term.onData((d) => this.input(enc.encode(d)));
    term.onBinary((d) => this.input(Uint8Array.from(d, (c) => c.charCodeAt(0))));
    term.onResize(({ cols, rows }) => !this.silent && this.att && server.frame('R', this.att, enc.encode(JSON.stringify({ cols, rows }))));
    term.attachCustomKeyEventHandler((e) => this.onKey(e));
    // Claude Code turns on mouse tracking, so a plain drag selects inside Claude, which then
    // asks the terminal to copy via OSC 52 (ESC ] 52 ; c ; <base64> BEL). Honour that.
    term.parser.registerOscHandler(52, (data) => {
      const i = data.indexOf(';');
      const b64 = i < 0 ? '' : data.slice(i + 1);
      if (this.replaying || !b64 || b64 === '?') return true; // old output / clipboard reads: ignore
      try { copyText(dec.decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))); } catch {}
      return true;
    });
    this.el.addEventListener('contextmenu', (e) => this.onMenu(e));
    // image/file paste + drop -> upload to host, paste remote path
    this.el.addEventListener('paste', (e) => this.onPaste(e), true);
    this.el.addEventListener('dragover', (e) => { e.preventDefault(); this.el.classList.add('dragover'); });
    this.el.addEventListener('dragleave', () => this.el.classList.remove('dragover'));
    this.el.addEventListener('drop', (e) => this.onDrop(e));
    this.el.addEventListener('mousedown', () => { this.claim(); setTimeout(() => this.term.focus(), 0); }, true);
    // shown while another window (another computer) owns the session's size
    this.sizeTag = h('div', { class: 'term-sized', hidden: true });
    this.el.append(this.sizeTag);
    term.textarea.addEventListener('focus', () => this.el.classList.add('focused'));
    term.textarea.addEventListener('blur', () => this.el.classList.remove('focused'));
    this.ro = new ResizeObserver(() => this.doFit());
    this.ro.observe(this.el);
    this.tab = null;
  }
  input(bytes) {
    if (!this.att) return;
    if (this.replaying) {
      // while old output is replayed, xterm answers the queries in it (cursor position, device
      // attributes, focus...). Strip those auto-replies so they don't land in Claude's prompt,
      // but never drop what the user actually types.
      const txt = dec.decode(bytes).replace(/\x1b\[[?>=]?[0-9;]*[Rcn]|\x1b\[[IO]|\x1b\][0-9]+;[^\x07\x1b]*(\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\/g, '');
      if (!txt) return;
      bytes = enc.encode(txt);
    }
    this.claim();
    server.frame('D', this.att, bytes);
  }
  // ---- shared size: the window last typed/clicked in sets the pty size; the others follow it
  onSize(r) {
    this.remote = r;
    this.applySize();
  }
  ownDims() {
    const d = this.fit.proposeDimensions();
    return d && d.cols > 1 ? d : null;
  }
  applySize() {
    const r = this.remote, own = this.ownDims();
    const follow = r && !r.mine && own && (r.cols !== own.cols || r.rows !== own.rows);
    this.passive = !!follow;
    const xel = this.term.element;
    if (!follow) {
      if (xel.style.transform) { xel.style.transform = ''; }
      this.sizeTag.hidden = true;
      if (own && (this.term.cols !== own.cols || this.term.rows !== own.rows)) this.doFit();
      return;
    }
    if (this.term.cols !== r.cols || this.term.rows !== r.rows) {
      this.silent = true;
      try { this.term.resize(r.cols, r.rows); } finally { this.silent = false; }
    }
    const scr = xel.querySelector('.xterm-screen');
    const sw = scr?.offsetWidth || 1, sh = scr?.offsetHeight || 1;
    const k = Math.min(1, (this.el.clientWidth - 4) / sw, (this.el.clientHeight - 4) / sh);
    xel.style.transformOrigin = '0 0';
    xel.style.transform = k < 0.999 ? `scale(${k})` : '';
    this.sizeTag.textContent = `${r.cols}×${r.rows} · sized by another window — click or type to fit this one`;
    this.sizeTag.hidden = false;
  }
  claim() {
    if (!this.passive || !this.att) return;
    this.passive = false;
    this.term.element.style.transform = '';
    this.sizeTag.hidden = true;
    this.silent = true;
    try { this.fit.fit(); } catch {} finally { this.silent = false; }
    server.frame('R', this.att, enc.encode(JSON.stringify({ cols: this.term.cols, rows: this.term.rows, claim: true })));
  }
  onKey(e) {
    if (e.type !== 'keydown') return true;
    if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey) { this.input(enc.encode('\x1b\r')); e.preventDefault(); return false; }
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'v') return false; // let the browser fire a paste event (handles images)
    if ((e.ctrlKey || e.metaKey) && k === 'c' && (e.shiftKey || this.term.hasSelection())) {
      if (this.term.hasSelection()) { copyText(this.term.getSelection()); this.term.clearSelection(); }
      e.preventDefault();
      return false;
    }
    if (e.ctrlKey && e.shiftKey && (k === 'n' || k === 'w' || e.code === 'Backquote')) return false; // app shortcuts
    if (e.altKey && /^[1-9]$/.test(e.key)) return false;
    return true;
  }
  onMenu(e) {
    const sel = this.term.getSelection();
    ctxmenu(e, [
      [sel ? 'Copy' : `Copy (${IS_MAC ? 'Option' : 'Shift'}+drag to select first)`, () => sel && copyText(sel)],
      ['Paste', () => pasteInto(this)],
      ['Select all', () => this.term.selectAll()],
      '-',
      ['Copy whole screen', () => copyText(screenText(this.term))],
    ]);
  }
  async onPaste(e) {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return; // plain text: xterm handles it (bracketed paste)
    e.preventDefault(); e.stopPropagation();
    this.sendFiles(files);
  }
  async onDrop(e) {
    e.preventDefault();
    this.el.classList.remove('dragover');
    const p = e.dataTransfer.getData('application/x-ccdeck-path');
    if (p) {
      const [host, path] = JSON.parse(p);
      if (host === this.host) this.term.paste(shq(path) + ' ');
      else toast(`That file is on ${host}, this session is on ${this.host}`, true);
      this.term.focus();
      return;
    }
    const files = [...e.dataTransfer.files];
    if (files.length) this.sendFiles(files);
  }
  async sendFiles(files) {
    const tt = toast(`Uploading ${files.length} file(s) to ${this.host}…`, false, 60000);
    try {
      const paths = [];
      for (const f of files) {
        if (f.size > 50 * 1024 * 1024) { toast(`${f.name} is over 50MB, skipped`, true); continue; }
        const b64 = await fileB64(f);
        let name = f.name || 'pasted.png';
        if (name === 'image.png' || !f.name) name = 'paste.' + ((f.type.split('/')[1] || 'png').replace('jpeg', 'jpg'));
        const r = await server.rpc(this.host, 'upload', { name, b64 });
        paths.push(r.path);
      }
      if (paths.length) this.term.paste(paths.map(shq).join(' ') + ' ');
      this.term.focus();
    } catch (err) { toast('Upload failed: ' + err.message, true); }
    tt.remove();
  }
  doFit() {
    if (!this.el.classList.contains('active') || !this.el.offsetWidth) return;
    if (this.passive) {
      // following another window's size: remember ours with the session, just rescale
      const own = this.ownDims();
      if (own && this.att) server.frame('R', this.att, enc.encode(JSON.stringify(own)));
      return this.applySize();
    }
    try { this.fit.fit(); } catch {}
  }
  async attach() {
    if (this.att) { server.call({ t: 'detach', att: this.att }).catch(() => {}); byAtt.delete(this.att); }
    this.att = ++attSeq;
    byAtt.set(this.att, this);
    this.setState('connecting', 'connecting…');
    this.passive = false; this.remote = null;
    this.term.element.style.transform = ''; this.sizeTag.hidden = true;
    this.doFit();
    try {
      await server.call({ t: 'attach', att: this.att, host: this.host, session: this.id, cols: this.term.cols, rows: this.term.rows });
    } catch (e) {
      this.setState('dead', e.message);
    }
  }
  onFrame(t, payload) {
    switch (t) {
      case 'H': {
        const hello = JSON.parse(dec.decode(payload));
        this.term.reset();
        this.replaying = true;
        clearTimeout(this.replayTimer);
        this.replayTimer = setTimeout(() => { this.replaying = false; }, 4000); // never get stuck
        this.setState(hello.exited ? 'exited' : 'live');
        break;
      }
      case 'D': this.term.write(payload); break;
      case 'S': this.onSize(JSON.parse(dec.decode(payload))); break;
      case 'Z':
        this.term.write('', () => {
          this.replaying = false;
          clearTimeout(this.replayTimer);
          if (this === activeTerm && (document.activeElement === document.body || !$('#main').contains(document.activeElement) || $('#main').classList.contains('no-editor'))) focusTerm();
          if (this.state === 'live') this.setState('live');
          // the holder jiggles the pty size so the app repaints; make sure our size is current
          server.frame('R', this.att, enc.encode(JSON.stringify({ cols: this.term.cols, rows: this.term.rows })));
        });
        break;
      case 'E': {
        const ex = JSON.parse(dec.decode(payload));
        this.setState('exited', `process exited${ex.code != null ? ' (code ' + ex.code + ')' : ''} — output kept; ✕ to remove`);
        listSessions(this.host);
        break;
      }
      case 'C': {
        const why = dec.decode(payload);
        if (why === 'transport') this.setState('reconnecting', `connection to ${this.host} lost — reconnecting… (session is still running there)`);
        else if (this.state !== 'exited') this.setState('dead', why === 'gone' ? 'session no longer exists on host' : 'detached');
        break;
      }
    }
  }
  onServerLost(wasUp) {
    if (this.att) byAtt.delete(this.att);
    this.att = 0;
    if (wasUp) this.setState('reconnecting', 'ccdeck server restarting — will reattach…');
  }
  updateMeta(s) {
    const hadCwd = !!this.meta?.cwd;
    this.meta = s;
    if (activeTerm === this && !hadCwd && s.cwd && !workspaces()[this.key]) renderTree();
    if (this.tab) $('.label', this.tab).textContent = s.name || s.id;
    if (s.state === 'lost' && this.state !== 'dead') this.setState('dead', 'holder process is gone (host rebooted?) — right-click the session › Resume');
  }
  setState(state, msg) {
    this.state = state;
    this.banner.hidden = !msg || state === 'live';
    this.banner.textContent = msg || '';
    this.banner.className = 'term-banner' + (state === 'dead' ? ' bad' : state === 'reconnecting' || state === 'connecting' ? ' warn' : '');
    if (this.tab) $('.dot', this.tab).className = 'dot ' + ({ live: 'running', exited: 'exited', dead: 'lost' }[state] || 'connecting');
    if (activeTerm === this) updateStatus();
  }
  close(kill = false) {
    if (this.att) { server.call({ t: 'detach', att: this.att }).catch(() => {}); byAtt.delete(this.att); }
    this.ro.disconnect();
    this.term.dispose();
    this.el.remove();
    this.tab?.remove();
    terms.delete(this.key);
    if (activeTerm === this) { activeTerm = null; const n = [...terms.values()].pop(); n ? activateTerm(n) : (updateEmpty(), renderTree()); }
    renderHosts();
    save();
  }
}

function onFrame(buf) {
  const t = String.fromCharCode(buf[0]);
  const att = new DataView(buf.buffer, buf.byteOffset).getUint32(1);
  const tt = byAtt.get(att);
  if (tt) tt.onFrame(t, buf.subarray(5));
}

function openTerm(host, id, meta, activate = true) {
  if (String(id).includes("@")) return toast("That is a hidden process and can't be shown: right-click it in the sidebar › Stop this process", true, 8000);
  const key = host + '/' + id;
  let t = terms.get(key);
  if (!t) {
    t = new TermTab(host, id, meta);
    terms.set(key, t);
    t.tab = h('div', { class: 'tab', title: `${host} · ${meta?.cwd || ''}`,
      onclick: () => activateTerm(t),
      onauxclick: (e) => { if (e.button === 1) t.close(); },
      oncontextmenu: (e) => ctxmenu(e, [
        ['Detach (keep running)', () => t.close()],
        ['Rename…', () => renameSession(host, t.meta)],
        ['Send image/file…', () => pickFiles((fs) => t.sendFiles(fs))],
        ['Show folder in explorer', () => setExplorer(host, t.meta.cwd)],
        ['Reattach', () => t.attach()],
        '-', ['Kill session', () => killSession(host, t.meta)],
      ]) },
      h('span', { class: 'dot connecting' }),
      h('span', { class: 'label' }, meta?.name || id),
      h('span', { class: 'host-tag' }, host),
      h('span', { class: 'x', title: 'Detach (session keeps running)', onclick: (e) => { e.stopPropagation(); t.close(); } }, '×'));
    $('#term-tabs').insertBefore(t.tab, $('#term-tabs .spacer'));
    // background tabs attach lazily on first activation so they get their real size
    // (a hidden xterm can't be measured, and attaching at 80x24 makes Claude redraw tiny)
  }
  if (activate) activateTerm(t);
  save();
  return t;
}
function activateTerm(t) {
  activeTerm = t;
  for (const x of terms.values()) {
    x.el.classList.toggle('active', x === t);
    x.tab.classList.toggle('active', x === t);
  }
  updateEmpty();
  requestAnimationFrame(() => {
    t.doFit();
    t.term.focus();
    if (server.up && (!t.att || t.state === 'dead')) t.attach();
  });
  if (treeKey !== wsKey()) renderTree();
  renderHosts();
  updateStatus();
  save();
}
function focusTerm() {
  if (activeTerm && !$('#modal-root').children.length) requestAnimationFrame(() => activeTerm && activeTerm.term.focus());
}
function toggleEditor() {
  const hidden = $('#main').classList.toggle('no-editor');
  if (hidden) focusTerm(); else if (editor && activeFile) editor.focus();
}
function updateEmpty() { $('#term-empty').hidden = terms.size > 0; }
function updateStatus() {
  const t = activeTerm;
  $('#st-right').textContent = t ? `${t.host} · ${t.meta.name || t.id} · ${t.id} · ${t.state}` : '';
}
function pickFiles(cb) {
  const inp = $('#file-pick');
  inp.value = '';
  inp.onchange = () => cb([...inp.files]);
  inp.click();
}
function fileB64(f) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] || '');
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

// ------------------------------------------------------------------------- explorer
const expanded = new Set(JSON.parse(localStorage.getItem('ccdeck.expanded') || '[]'));
let selectedNode = null;
function saveExpanded() { localStorage.setItem('ccdeck.expanded', JSON.stringify([...expanded].slice(-500))); }

// The explorer is a multi-root workspace (like VS Code's "Add Folder to Workspace").
// Roots can be on different hosts. Persisted in ui.workspace.
const rootKey = (r) => 'root:' + r.host + ':' + r.path;
const within = (p, root) => p === root || p.startsWith(root.endsWith('/') ? root : root + '/');
// Each session has its own workspace, like a VS Code window: switching session
// switches the explorer. Key '' is the workspace shown when no session is active.
const wsKey = () => activeTerm ? activeTerm.key : '';
function workspaces() {
  if (!ui.workspaces || typeof ui.workspaces !== 'object') {
    const old = Array.isArray(ui.workspace) ? ui.workspace
      : ui.explorer && ui.explorer.path ? [{ host: ui.explorer.host, path: ui.explorer.path }] : [];
    ui.workspaces = { '': old };
    delete ui.workspace;
  }
  return ui.workspaces;
}
// The active session's folder list. A session seen for the first time starts with its cwd.
function workspace() {
  const all = workspaces(), k = wsKey();
  if (!all[k]) {
    if (!activeTerm) all[k] = [];
    else if (activeTerm.meta?.cwd) all[k] = [{ host: activeTerm.host, path: activeTerm.meta.cwd }];
    else return []; // cwd not known yet; seeded once the session list arrives
  }
  return all[k];
}
function setWorkspace(list) { workspaces()[wsKey()] = list; }
let treeKey = null; // whose workspace the tree is showing
async function addFolder(host, path) {
  if (!host || !path) {
    host = host || activeTerm?.host || workspace()[0]?.host || [...hosts.keys()][0];
    const r = await modal('Add folder to workspace', [
      { key: 'host', label: 'Host', type: 'select', value: host, options: [...hosts.keys()] },
      { key: 'path', label: 'Folder — click to browse, double-click to add', type: 'dir', hostKey: 'host', value: path || activeTerm?.meta?.cwd || hosts.get(host)?.info?.home || '~' },
    ], 'Add');
    if (!r) return;
    host = r.host; path = r.path;
  }
  path = path.replace(/(.)\/+$/, '$1');
  const ws = workspace();
  const isNew = !ws.some((w) => w.host === host && w.path === path);
  if (isNew) setWorkspace([...ws, { host, path }]);
  if (isNew) offerAddDir(host, path);
  expanded.add(rootKey({ host, path }));
  saveExpanded(); save(); renderTree();
}
function offerAddDir(host, path) {
  // the workspace belongs to the active session, so only that session is offered the folder
  const targets = [activeTerm].filter((t) => t && t.host === host && t.state === 'live' && isClaude(t.meta.cmd) && !within(path, t.meta.cwd || ''));
  if (!targets.length) return;
  const el = toast(h('span', {},
    `Tell Claude in ${targets[0].meta.name || targets[0].id} about ${basename(path)}? `,
    h('button', { class: 'primary', style: 'margin-left:6px', onclick: () => {
      el.remove();
      for (const t of targets) sendAddDir(t, path);
      toast('Sent /add-dir. Claude asks you to confirm (session only, or remember).');
    } }, 'Add to Claude'),
    h('button', { style: 'margin-left:4px', onclick: () => el.remove() }, 'No')), false, 20000);
}
function sendAddDir(t, path) {
  // trailing space closes Claude's path autocomplete so Enter submits the command
  t.input(enc.encode('/add-dir ' + path + ' '));
  setTimeout(() => t.input(enc.encode('\r')), 400);
}
function removeFolder(root) {
  setWorkspace(workspace().filter((w) => !(w.host === root.host && w.path === root.path)));
  save(); renderTree();
}
// "Browse cwd" / "Reveal": expand inside an existing root, otherwise add it as a root
async function setExplorer(host, path) {
  if (!path || path === '~') { await server.call({ t: 'connect', host }); path = (await server.rpc(host, 'ls', { path: '~' })).path; }
  const root = workspace().filter((w) => w.host === host && within(path, w.path)).sort((x, y) => y.path.length - x.path.length)[0];
  if (!root) return addFolder(host, path);
  expanded.add(rootKey(root));
  let cur = root.path;
  for (const part of path.slice(root.path.length).split('/').filter(Boolean)) { cur = joinp(cur, part); expanded.add(host + ':' + cur); }
  saveExpanded();
  await renderTree();
  setTimeout(() => document.querySelector(`.node[title="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'center' }), 400);
}
async function renderTree() {
  const root = $('#tree');
  root.innerHTML = '';
  if (treeKey !== wsKey()) selectedNode = null;
  treeKey = wsKey();
  $('#ws-title').textContent = activeTerm ? (activeTerm.meta?.name || activeTerm.id) : '';
  $('#ws-title').title = activeTerm ? `Folders for session ${activeTerm.key}` : '';
  const ws = workspace();
  if (!ws.length) {
    root.append(h('div', { class: 'ws-empty' },
      h('p', { class: 'dim' }, 'No folders in the workspace.'),
      h('button', { class: 'primary', onclick: () => addFolder() }, 'Add folder…'),
      activeTerm?.meta?.cwd ? h('button', { onclick: () => addFolder(activeTerm.host, activeTerm.meta.cwd) }, `Add ${basename(activeTerm.meta.cwd)} (${activeTerm.host})`) : null));
    return;
  }
  const multiHost = new Set(ws.map((w) => w.host)).size > 1 || ws[0].host !== 'local';
  for (const w of ws) {
    const k = rootKey(w);
    const kids = h('div');
    const open = expanded.has(k) || !localStorage.getItem('ccdeck.seen.' + k);
    localStorage.setItem('ccdeck.seen.' + k, '1');
    if (open) expanded.add(k);
    const tw = h('span', { class: 'tw' }, open ? '▾' : '▸');
    const head = h('div', { class: 'ws-root', title: `${w.host}:${w.path}`,
      onclick: () => {
        selectedNode = { host: w.host, path: w.path, dir: true };
        if (expanded.has(k)) { expanded.delete(k); kids.innerHTML = ''; tw.textContent = '▸'; }
        else { expanded.add(k); tw.textContent = '▾'; loadRoot(); }
        saveExpanded();
      },
      oncontextmenu: (e) => ctxmenu(e, [
        ['New session here…', () => newSession(w.host, w.path)],
        ['New terminal here', () => newTerminal(w.host, w.path)],
        ['New file…', () => newFileIn(w.host, w.path)], ['New folder…', () => newDirIn(w.host, w.path)],
        ['Upload files here…', () => pickFiles((fs) => uploadTo(w.host, w.path, fs))],
        ['Paste path into terminal', () => activeTerm && activeTerm.term.paste(shq(w.path) + ' ')],
        ['Copy path', () => navigator.clipboard.writeText(w.path)],
        ['Add to Claude in the active session (/add-dir)', () => activeTerm && (activeTerm.host === w.host ? sendAddDir(activeTerm, w.path) : toast(`Active session is on ${activeTerm.host}, this folder is on ${w.host}`, true))],
        ['Refresh', () => renderTree()],
        '-', ['Remove folder from workspace', () => removeFolder(w)],
      ]) },
      tw, h('span', { class: 'nm' }, basename(w.path)),
      multiHost ? h('span', { class: 'ws-host' }, w.host) : null,
      h('span', { class: 'btns' },
        h('button', { title: 'New session here', onclick: (e) => { e.stopPropagation(); newSession(w.host, w.path); } }, '▶'),
        h('button', { title: 'New file', onclick: (e) => { e.stopPropagation(); newFileIn(w.host, w.path); } }, '＋'),
        h('button', { title: 'Remove from workspace', onclick: (e) => { e.stopPropagation(); removeFolder(w); } }, '×')));
    head.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); head.classList.add('droptarget'); } });
    head.addEventListener('dragleave', () => head.classList.remove('droptarget'));
    head.addEventListener('drop', (e) => { e.preventDefault(); head.classList.remove('droptarget'); uploadTo(w.host, w.path, [...e.dataTransfer.files]); });
    root.append(head, kids);
    const loadRoot = async () => {
      kids.innerHTML = '';
      kids.append(h('div', { class: 'dim', style: 'padding-left:24px' }, hosts.get(w.host)?.state === 'up' ? 'loading…' : `connecting to ${w.host}…`));
      try { await server.call({ t: 'connect', host: w.host }); } catch (e) { kids.innerHTML = ''; return kids.append(h('div', { class: 'dim', style: 'padding-left:24px' }, e.message)); }
      loadInto(kids, w.host, w.path, 1);
    };
    if (open) loadRoot();
  }
}
function renderDir(box, host, listing, depth) {
  box.innerHTML = '';
  for (const it of listing.items) {
    const p = joinp(listing.path, it.name);
    const k = host + ':' + p;
    const kids = h('div');
    const node = h('div', {
      class: 'node' + (it.dir ? ' dir' : '') + (it.name.startsWith('.') ? ' hidden' : ''),
      style: `padding-left:${8 + depth * 12}px`, draggable: 'true', title: p,
      onclick: async () => {
        selectNode(node, { host, path: p, dir: it.dir });
        if (it.dir) {
          if (expanded.has(k)) { expanded.delete(k); kids.innerHTML = ''; tw.textContent = '▸'; }
          else { expanded.add(k); tw.textContent = '▾'; await loadInto(kids, host, p, depth + 1); }
          saveExpanded();
        } else openPath(host, p);
      },
      oncontextmenu: (e) => { selectNode(node, { host, path: p, dir: it.dir }); ctxmenu(e, nodeMenu(host, p, it.dir, listing.path)); },
      ondragstart: (e) => {
        e.dataTransfer.setData('application/x-ccdeck-path', JSON.stringify([host, p]));
        e.dataTransfer.setData('text/plain', p);
      },
    });
    const tw = h('span', { class: 'tw' }, it.dir ? (expanded.has(k) ? '▾' : '▸') : '');
    node.append(tw, h('span', { class: 'nm' }, it.name));
    if (it.dir) {
      // drop local files onto a folder to upload them there
      node.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); node.classList.add('droptarget'); } });
      node.addEventListener('dragleave', () => node.classList.remove('droptarget'));
      node.addEventListener('drop', (e) => { e.preventDefault(); node.classList.remove('droptarget'); uploadTo(host, p, [...e.dataTransfer.files]); });
    }
    box.append(node, kids);
    if (it.dir && expanded.has(k)) loadInto(kids, host, p, depth + 1);
  }
  if (!listing.items.length) box.append(h('div', { class: 'dim', style: `padding-left:${20 + depth * 12}px` }, '(empty)'));
}
async function loadInto(box, host, path, depth) {
  try { renderDir(box, host, await server.rpc(host, 'ls', { path }), depth); }
  catch (e) { box.innerHTML = ''; box.append(h('div', { class: 'dim', style: `padding-left:${20 + depth * 12}px` }, e.message)); }
}
function selectNode(node, info) {
  document.querySelectorAll('.node.sel').forEach((n) => n.classList.remove('sel'));
  node.classList.add('sel');
  selectedNode = info;
}
function nodeMenu(host, p, isDir, parent) {
  const dir = isDir ? p : parent;
  const items = [];
  if (!isDir) items.push(['Open', () => openPath(host, p)]);
  if (!isDir && viewKind(p)) items.push(['Open in editor', () => openFile(host, p)]);
  if (isDir) items.push(['New session here…', () => newSession(host, p)], ['New terminal here', () => newTerminal(host, p)], ['Add folder to workspace', () => addFolder(host, p)]);
  items.push(
    ['Paste path into terminal', () => { if (activeTerm) { activeTerm.term.paste(shq(p) + ' '); activeTerm.term.focus(); } }],
    ['Copy path', () => navigator.clipboard.writeText(p)],
    '-',
    ['New file…', () => newFileIn(host, dir)],
    ['New folder…', () => newDirIn(host, dir)],
    ['Upload files here…', () => pickFiles((fs) => uploadTo(host, dir, fs))],
    ['Rename…', async () => {
      const r = await modal('Rename', [{ key: 'name', label: 'New name', value: basename(p) }], 'Rename');
      if (r && r.name) { await server.rpc(host, 'move', { src: p, dst: joinp(dirname(p), r.name) }).catch((e) => toast(e.message, true)); renderTree(); }
    }],
    ['Delete', async () => {
      if (!(await confirmBox(`Delete ${p}${isDir ? ' and everything in it' : ''}?`, 'Delete'))) return;
      await server.rpc(host, 'delete', { path: p }).catch((e) => toast(e.message, true));
      renderTree();
    }],
  );
  return items;
}
function targetLoc() {
  if (selectedNode) return { host: selectedNode.host, dir: selectedNode.dir ? selectedNode.path : dirname(selectedNode.path) };
  const w = workspace()[0];
  return w ? { host: w.host, dir: w.path } : null;
}
async function newFileIn(host, dir) {
  const r = await modal('New file', [{ key: 'name', label: `In ${dir}`, value: '' }], 'Create');
  if (!r || !r.name) return;
  const p = joinp(dir, r.name);
  try { await server.rpc(host, 'write', { path: p, text: '' }); renderTree(); openFile(host, p); }
  catch (e) { toast(e.message, true); }
}
async function newDirIn(host, dir) {
  const r = await modal('New folder', [{ key: 'name', label: `In ${dir}`, value: '' }], 'Create');
  if (!r || !r.name) return;
  await server.rpc(host, 'mkdir', { path: joinp(dir, r.name) }).catch((e) => toast(e.message, true));
  renderTree();
}
async function uploadTo(host, dir, fs) {
  for (const f of fs) {
    try { await server.rpc(host, 'write', { path: joinp(dir, f.name), b64: await fileB64(f) }); }
    catch (e) { toast(`${f.name}: ${e.message}`, true); }
  }
  toast(`Uploaded ${fs.length} file(s) to ${dir}`);
  renderTree();
}

// ------------------------------------------------------------------------- editor (Monaco)
const files = new Map(); // key -> {host, path, model, mtime, tab, savedVersion, view}
let activeFile = null;
let editor = null;
const monacoReady = new Promise((resolve) => {
  require.config({ paths: { vs: '/vendor/monaco/vs' } });
  require(['vs/editor/editor.main'], () => {
    monaco.editor.defineTheme('ccdeck', { base: 'vs-dark', inherit: true, rules: [], colors: { 'editor.background': '#1e1f22' } });
    editor = monaco.editor.create($('#editor-host'), {
      theme: 'ccdeck', automaticLayout: true, fontSize: 13, minimap: { enabled: true }, scrollBeyondLastLine: false,
      fontFamily: getComputedStyle(document.body).getPropertyValue('--mono'), renderWhitespace: 'selection', model: null,
    });
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => activeFile && saveFile(activeFile));
    resolve();
  });
});

async function openFile(host, path, activate = true) {
  const key = host + ':' + path;
  let f = files.get(key);
  if (!f) {
    await monacoReady;
    let r;
    try { r = await server.rpc(host, 'read', { path }); }
    catch (e) { return toast(e.message, true); }
    if (r.binary) return toast(`${basename(path)} is binary (${r.size} bytes) — not opening`, true);
    const uri = monaco.Uri.from({ scheme: 'ccdeck', authority: host.replace(/[^\w.-]/g, '_'), path: path.startsWith('/') ? path : '/' + path });
    const model = monaco.editor.getModel(uri) || monaco.editor.createModel(r.text, undefined, uri);
    f = { key, host, path, model, mtime: r.mtime, savedVersion: model.getAlternativeVersionId(), view: null };
    f.tab = h('div', { class: 'tab', title: `${host}:${path}`, onclick: () => activateFile(f),
      onauxclick: (e) => { if (e.button === 1) closeFile(f); },
      oncontextmenu: (e) => ctxmenu(e, [
        ['Save', () => saveFile(f)], ['Reload from disk', () => reloadFile(f)],
        ['Paste path into terminal', () => activeTerm && activeTerm.term.paste(shq(path) + ' ')],
        ['Reveal in explorer', () => setExplorer(host, dirname(path))], '-', ['Close', () => closeFile(f)],
      ]) },
      h('span', { class: 'label' }, basename(path)),
      h('span', { class: 'x', title: 'Close', onclick: (e) => { e.stopPropagation(); closeFile(f); } }, h('span', { class: 'xc' }, '×')));
    model.onDidChangeContent(() => {
      f.tab.classList.toggle('dirty', model.getAlternativeVersionId() !== f.savedVersion);
      if (f === activeFile && f.preview) mdRenderSoon();
    });
    files.set(key, f);
    $('#editor-tabs').insertBefore(f.tab, $('#editor-tabs .spacer'));
  }
  if (activate) activateFile(f);
  save();
  return f;
}
function activateFile(f, focus = true) {
  if (activeFile && editor) activeFile.view = editor.saveViewState();
  activeFile = f;
  $('#main').classList.remove('no-editor');
  $('#editor-host .empty')?.remove();
  editor.setModel(f.model);
  if (f.view) editor.restoreViewState(f.view);
  if (focus) editor.focus();
  for (const x of files.values()) x.tab.classList.toggle('active', x === f);
  mdSync();
  save();
}
async function saveFile(f, force = false) {
  try {
    const r = await server.rpc(f.host, 'write', { path: f.path, text: f.model.getValue(), expect_mtime: force ? null : f.mtime });
    if (r.conflict) {
      if (await confirmBox(`${basename(f.path)} changed on disk since you opened it (Claude may have edited it). Overwrite?`, 'Overwrite')) return saveFile(f, true);
      return;
    }
    f.mtime = r.mtime;
    f.savedVersion = f.model.getAlternativeVersionId();
    f.tab.classList.remove('dirty');
  } catch (e) { toast('Save failed: ' + e.message, true); }
}
async function reloadFile(f) {
  try {
    const r = await server.rpc(f.host, 'read', { path: f.path });
    f.model.setValue(r.text);
    f.mtime = r.mtime;
    f.savedVersion = f.model.getAlternativeVersionId();
    f.tab.classList.remove('dirty');
  } catch (e) { toast(e.message, true); }
}
// pick up edits Claude makes to open files: reload clean buffers whose mtime changed
setInterval(async () => {
  if (!activeFile || document.hidden) return;
  const f = activeFile;
  if (f.tab.classList.contains('dirty')) return;
  try {
    const r = await server.rpc(f.host, 'read', { path: f.path });
    if (r.mtime !== f.mtime && !f.tab.classList.contains('dirty') && !r.binary) {
      const view = editor.saveViewState();
      f.model.setValue(r.text); f.mtime = r.mtime; f.savedVersion = f.model.getAlternativeVersionId();
      editor.restoreViewState(view);
    }
  } catch {}
}, 2500);
// ------------------------------------------------------------------------- markdown preview
// .md files get a Preview button: GitHub-style rendering with mermaid diagrams, live while you
// (or Claude) edit. Libraries load on first use; mermaid (~5 MB) only when a doc has a diagram.
const isMd = (p) => /\.(md|markdown|mdx)$/i.test(p);
let mdLibs = null, mermaidLib = null, mdTimer = null, mdShown = null, mdSeq = 0;
// UMD bundles would register with Monaco's AMD loader rather than window: run them with
// define/module/exports shadowed so they fall back to setting the global.
async function loadUmd(src) {
  const r = await fetch(src);
  if (!r.ok) throw new Error(`failed to load ${src}`);
  new Function('define', 'module', 'exports', await r.text() + `\n//# sourceURL=${src}`)();
}
const loadMdLibs = () => mdLibs ||= Promise.all([loadUmd('/vendor/marked/marked.umd.js'), loadUmd('/vendor/dompurify/purify.min.js')])
  .catch((e) => { mdLibs = null; throw e; });
// mermaid is a plain browser bundle (no AMD), and its top-level var must land on window: script tag
const loadScript = (src) => new Promise((res, rej) => document.head.append(h('script', { src, onload: res, onerror: () => rej(new Error(`failed to load ${src}`)) })));
const loadMermaid = () => mermaidLib ||= loadScript('/vendor/mermaid/mermaid.min.js').then(() => {
  mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict', fontFamily: getComputedStyle(document.body).fontFamily });
}).catch((e) => { mermaidLib = null; throw e; });
function resolveRel(base, rel) {
  if (rel.startsWith('/')) return rel;
  const parts = base.split('/');
  for (const seg of rel.split('/')) {
    if (seg === '..') parts.length > 1 && parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/') || '/';
}
const slug = (t) => t.toLowerCase().trim().replace(/[^\w\- ]+/g, '').replace(/\s/g, '-');
function mdSync() {
  const f = activeFile, on = !!(f && isMd(f.path));
  const btn = $('#md-btn');
  btn.hidden = !on;
  btn.textContent = on && f.preview ? 'Edit' : 'Preview';
  btn.title = on && f.preview ? 'Back to the source' : 'Show the formatted document (mermaid diagrams included)';
  const pane = $('#md-preview');
  if (mdShown && mdShown !== f) mdShown.mdScroll = pane.scrollTop;
  if (!on || !f.preview) { pane.hidden = true; mdShown = null; return; }
  pane.hidden = false;
  if (mdShown !== f) { mdShown = f; mdRender(f, true); }
}
function mdToggle() {
  const f = activeFile;
  if (!f || !isMd(f.path)) return;
  f.preview = !f.preview;
  mdSync();
  if (!f.preview) editor.focus();
  save();
}
function mdRenderSoon() { clearTimeout(mdTimer); mdTimer = setTimeout(() => activeFile?.preview && mdRender(activeFile), 300); }
async function mdRender(f, restoreScroll = false) {
  const pane = $('#md-preview'), seq = ++mdSeq;
  try { await loadMdLibs(); } catch (e) { pane.textContent = e.message; return; }
  const out = h('div', { class: 'md-body' });
  out.innerHTML = DOMPurify.sanitize(marked.parse(f.model.getValue(), { gfm: true }));
  const seen = {};
  for (const el of out.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    let id = slug(el.textContent); if (seen[id] != null) id += '-' + ++seen[id]; else seen[id] = 0;
    el.id = id;
  }
  // diagrams: rendered off-screen first so a re-render never flashes the raw code
  const blocks = [...out.querySelectorAll('pre > code.language-mermaid')];
  if (blocks.length) {
    try { await loadMermaid(); } catch (e) { toast(e.message, true); }
    for (const [i, code] of blocks.entries()) {
      const box = h('div', { class: 'md-mermaid' });
      if (window.mermaid) {
        try { box.innerHTML = (await mermaid.render(`mmd-${seq}-${i}`, code.textContent)).svg; }
        catch (e) {
          document.getElementById(`dmmd-${seq}-${i}`)?.remove(); // mermaid leaves its scratch element behind on errors
          box.classList.add('bad'); box.append(h('div', {}, 'mermaid: ' + (e.message || e)), h('pre', {}, code.textContent));
        }
      }
      code.parentElement.replaceWith(box);
    }
  }
  // images next to the doc live on the session's host: fetch them over the connection
  f.mdImgs ||= new Map();
  await Promise.all([...out.querySelectorAll('img[src]')].map(async (img) => {
    const src = img.getAttribute('src');
    if (/^(https?:|data:|blob:)/i.test(src)) return;
    const p = resolveRel(dirname(f.path), decodeURIComponent(src.split(/[?#]/)[0]));
    if (!f.mdImgs.has(p)) {
      try {
        const r = await server.rpc(f.host, 'readb64', { path: p });
        const bytes = Uint8Array.from(atob(r.b64), (c) => c.charCodeAt(0));
        f.mdImgs.set(p, URL.createObjectURL(new Blob([bytes], { type: MIME_BY_EXT[p.split('.').pop().toLowerCase()] || '' })));
      } catch { f.mdImgs.set(p, ''); }
    }
    img.src = f.mdImgs.get(p) || '';
    if (!img.src) img.alt = `[missing image: ${src}]`;
  }));
  if (seq !== mdSeq || mdShown !== f) return; // a newer render or another file took over
  const top = restoreScroll ? f.mdScroll || 0 : pane.scrollTop;
  pane.replaceChildren(out);
  pane.scrollTop = top;
}
function mdClick(e) {
  const a = e.target.closest('a[href]');
  if (!a || !activeFile) return;
  e.preventDefault();
  const href = a.getAttribute('href'), f = activeFile;
  if (href.startsWith('#')) return $('#md-preview').querySelector(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`)?.scrollIntoView();
  if (/^(https?:|mailto:)/i.test(href)) return window.open(href, '_blank', 'noopener');
  if (/^file:/i.test(href)) return openUri(f.host, href);
  if (/^[a-z][\w+.-]*:/i.test(href)) return;
  openPath(f.host, resolveRel(dirname(f.path), decodeURIComponent(href.split(/[?#]/)[0])));
}

async function closeFile(f) {
  if (f.tab.classList.contains('dirty') && !(await confirmBox(`Discard unsaved changes to ${basename(f.path)}?`, 'Discard'))) return;
  f.model.dispose();
  for (const u of f.mdImgs?.values() || []) URL.revokeObjectURL(u);
  f.tab.remove();
  files.delete(f.key);
  if (activeFile === f) {
    activeFile = null;
    const n = [...files.values()].pop();
    if (n) activateFile(n);
    else { editor.setModel(null); $('#main').classList.add('no-editor'); mdSync(); }
  }
  save();
}

// ------------------------------------------------------------------------- layout & shortcuts
function setupDividers() {
  const app = $('#app');
  app.style.setProperty('--side-w', ui.sideW + 'px');
  app.style.setProperty('--editor-w', ui.editorW + '%');
  app.style.setProperty('--sessions-h', ui.sessionsH + '%');
  const drag = (el, onMove) => el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const mm = (ev) => onMove(ev);
    const mu = () => { removeEventListener('mousemove', mm); removeEventListener('mouseup', mu); save(); document.body.style.cursor = ''; };
    addEventListener('mousemove', mm); addEventListener('mouseup', mu);
  });
  drag($('#main-divider'), (e) => {
    const r = $('#main').getBoundingClientRect();
    ui.editorW = Math.max(15, Math.min(85, ((e.clientX - r.left) / r.width) * 100));
    app.style.setProperty('--editor-w', ui.editorW + '%');
  });
  drag($('#side-divider'), (e) => {
    const r = $('#sidebar').getBoundingClientRect();
    ui.sessionsH = Math.max(10, Math.min(85, ((e.clientY - r.top) / r.height) * 100));
    app.style.setProperty('--sessions-h', ui.sessionsH + '%');
  });
  $('#sidebar').addEventListener('mousedown', (e) => {
    const r = $('#sidebar').getBoundingClientRect();
    if (e.clientX < r.right - 4) return;
    e.preventDefault();
    const mm = (ev) => { ui.sideW = Math.max(160, Math.min(600, ev.clientX)); app.style.setProperty('--side-w', ui.sideW + 'px'); };
    const mu = () => { removeEventListener('mousemove', mm); removeEventListener('mouseup', mu); save(); };
    addEventListener('mousemove', mm); addEventListener('mouseup', mu);
  });
}
document.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (e.ctrlKey && e.shiftKey && k === 'n') { e.preventDefault(); newSession(); }
  else if (e.ctrlKey && e.shiftKey && e.code === 'Backquote') { e.preventDefault(); newTerminal(); }
  else if (e.ctrlKey && e.shiftKey && k === 'e') { e.preventDefault(); toggleEditor(); }
  else if (e.altKey && /^[1-9]$/.test(e.key)) {
    const t = [...terms.values()][+e.key - 1];
    if (t) { e.preventDefault(); activateTerm(t); }
  }
}, true);

// ------------------------------------------------------------------------- boot
function boot() {
  $('#editor-tabs').append(h('span', { class: 'spacer' }),
    h('button', { class: 'tb-btn', id: 'md-btn', hidden: true, onclick: () => mdToggle() }, 'Preview'));
  $('#editor-host').append(h('div', { id: 'md-preview', hidden: true, onclick: mdClick }));
  const tabs = $('#term-tabs');
  tabs.append(h('span', { class: 'spacer' }),
    h('button', { class: 'tb-btn', title: 'Send image/file to the active session', onclick: () => activeTerm && pickFiles((fs) => activeTerm.sendFiles(fs)) }, 'Attach…'),
    h('button', { class: 'tb-btn', title: 'Toggle editor (Ctrl+Shift+E)', onclick: () => toggleEditor() }, 'Editor'),
    h('button', { class: 'tb-btn', title: 'New session (Ctrl+Shift+N)', onclick: () => newSession() }, '＋ New'));
  $('#main').classList.add('no-editor');
  setupDividers();
  $('#btn-add-host').onclick = addHost;
  $('#btn-refresh').onclick = renderTree;
  $('#btn-add-folder').onclick = () => addFolder();
  $('#btn-new-file').onclick = () => { const l = targetLoc(); l ? newFileIn(l.host, l.dir) : addFolder(); };
  $('#btn-new-dir').onclick = () => { const l = targetLoc(); l ? newDirIn(l.host, l.dir) : addFolder(); };

  let restored = false;
  server.onOpen.push(async () => {
    await refreshHosts().catch((e) => toast(e.message, true));
    if (!restored) {
      restored = true;
      for (const t of ui.terms) if (hosts.has(t.host) && !t.id.includes("@")) openTerm(t.host, t.id, null, false);
      const a = terms.get(ui.activeTerm) || [...terms.values()][0];
      if (a) activateTerm(a);
      updateEmpty();
      renderTree();
      const fl = ui.files.slice(); const af = ui.activeFile;
      for (const f of fl) { const o = await openFile(f.host, f.path, false).catch(() => {}); if (o && f.preview && isMd(o.path)) o.preview = true; }
      const fa = files.get(af) || [...files.values()][0];
      if (fa) activateFile(fa, false);
      focusTerm();
    } else {
      // server restarted: reattach the visible tab now, the rest when they're activated
      if (activeTerm) activeTerm.attach();
    }
    for (const x of hosts.values()) if (x.state === 'up') listSessions(x.name);
  });
  server.connect();
}
boot();

// ------------------------------------------------------------------------- self-update
// The server checks GitHub for a newer release tag; updating restarts only the local server,
// sessions keep running in their holders, and the page reloads onto the new version.
let updating = false;
let pageVer = null; // the server version this page was loaded from
function showVersion(v) {
  const right = $('#st-right');
  if (right) right.title = `ccdeck ${v.current}` + (v.latest ? ` · latest release ${v.latest}` : '');
  $('#st-update')?.remove();
  if (!v.available || updating) return;
  const b = h('button', { id: 'st-update', class: 'primary', title: `Update ccdeck ${v.current} → ${v.latest}. Sessions keep running.`,
    onclick: async () => {
      b.disabled = true; b.textContent = 'Updating…';
      try {
        await server.call({ t: 'update' });
        updating = true;
        toast(`Updating to ${v.latest}… the window reloads when it's done. Sessions keep running.`, false, 15000);
        setTimeout(() => { if (updating) { updating = false; b.disabled = false; b.textContent = `Update to ${v.latest}`; toast('Update did not finish: see ~/.config/ccdeck/update.log', true, 12000); } }, 120000);
      } catch (e) { b.disabled = false; b.textContent = `Update to ${v.latest}`; toast('Update failed: ' + e.message, true); }
    } }, `Update to ${v.latest}`);
  $('#status').insertBefore(b, $('#st-right'));
}
server.onOpen.push(async () => {
  try {
    const v = await server.call({ t: 'version' });
    if (updating && v.current) { location.reload(); return; }  // server came back after the update
    // the server was updated from elsewhere (CLI, another window): this page is old code,
    // so reload onto the new one, unless that would lose unsaved edits
    if (pageVer && v.current && v.current !== pageVer) {
      if (![...files.values()].some((f) => f.tab.classList.contains('dirty'))) { location.reload(); return; }
      $('#st-update')?.remove();
      $('#status').insertBefore(h('button', { id: 'st-update', class: 'primary', title: 'Save your edits first; reloading drops unsaved changes',
        onclick: () => location.reload() }, `Reload for ${v.current}`), $('#st-right'));
      return;
    }
    pageVer ||= v.current;
    showVersion(v);
  } catch {}
});

// ------------------------------------------------------------------------- install as an app
// Installed, Chrome gives ccdeck its own window, Dock/taskbar icon and Cmd-Tab entry
// instead of being one more Chrome window.
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  if ($('#st-install')) return;
  const b = h('button', { id: 'st-install', class: 'primary', title: 'Install ccdeck as its own app (Dock icon, Cmd-Tab / Alt-Tab)',
    onclick: async () => {
      if (!installPrompt) return;
      installPrompt.prompt();
      const { outcome } = await installPrompt.userChoice;
      if (outcome === 'accepted') { b.remove(); installPrompt = null; }
    } }, 'Install app');
  $('#status').insertBefore(b, $('#st-right'));
});
window.addEventListener('appinstalled', () => { $('#st-install')?.remove(); toast('ccdeck installed as an app: open it from the Dock / Spotlight / app menu.', false, 8000); });
