#!/usr/bin/env node
// ccdeck local server: bridges the browser UI to per-host `ccdeck.py mux` processes over ssh.
// The server is disposable — sessions live in holder processes on each host.
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { WebSocketServer } = require('ws');

const ROOT = path.resolve(__dirname, '..');
const REMOTE_SCRIPT = path.join(ROOT, 'remote', 'ccdeck.py');
const CONF_DIR = path.join(os.homedir(), '.config', 'ccdeck');
const HOSTS_FILE = path.join(CONF_DIR, 'hosts.json');
const TOKEN_FILE = path.join(CONF_DIR, 'token');
const PORT = parseInt(process.env.CCDECK_PORT || '7681', 10);
const BIND = '127.0.0.1';
const MUX_MAGIC = Buffer.from('\x00CCDECK-MUX-1\x00', 'latin1');

fs.mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();

function loadHosts() {
  try { return JSON.parse(fs.readFileSync(HOSTS_FILE, 'utf8')); }
  catch { return [{ name: 'local', target: 'local' }]; }
}
function saveHosts(h) { fs.writeFileSync(HOSTS_FILE, JSON.stringify(h, null, 2)); }
let hostsCfg = loadHosts();
if (!fs.existsSync(HOSTS_FILE)) saveHosts(hostsCfg);

function sshConfigHosts() {
  try {
    const txt = fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
    const out = new Set();
    for (const line of txt.split('\n')) {
      const m = line.match(/^\s*Host\s+(.+)$/i);
      if (m) for (const h of m[1].split(/\s+/)) if (h && !/[*?!]/.test(h)) out.add(h);
    }
    return [...out];
  } catch { return []; }
}

const scriptBuf = () => fs.readFileSync(REMOTE_SCRIPT);
const scriptHash = () => crypto.createHash('sha256').update(scriptBuf()).digest('hex').slice(0, 12);

const SSH_OPTS = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
  '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3'];

function run(cmd, args, input) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
    p.on('close', (code) => resolve({ code, out, err }));
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}

// --------------------------------------------------------------------------- host connection
class HostConn {
  constructor(cfg) {
    this.cfg = cfg;
    this.name = cfg.name;
    this.state = 'idle';
    this.error = null;
    this.info = null;
    this.proc = null;
    this.buf = Buffer.alloc(0);
    this.rid = 0;
    this.pending = new Map();
    this.nextCh = 1;
    this.atts = new Map(); // ch -> { ws, att, id, cols, rows }
    this.backoff = 1000;
    this.timer = null;
    this.wanted = false;
  }

  status() { return { name: this.name, target: this.cfg.target, state: this.state, error: this.error, info: this.info }; }
  setState(s, err) { this.state = s; this.error = err || null; broadcast({ t: 'host', ...this.status() }); }

  ensure() {
    this.wanted = true;
    if (this.state === 'up' || this.state === 'connecting') return;
    clearTimeout(this.timer);
    this.connect();
  }

  async connect() {
    this.setState('connecting');
    const target = this.cfg.target;
    let proc;
    try {
      if (target === 'local') {
        proc = spawn('python3', [REMOTE_SCRIPT, 'mux'], { stdio: ['pipe', 'pipe', 'pipe'] });
      } else {
        const hash = scriptHash();
        const rpath = `.ccdeck/bin/ccdeck-${hash}.py`;
        const py = this.cfg.python || 'python3';
        const cmd = `cd ~ && [ -f ${rpath} ] || exit 99; ln -sf ~/${rpath} ~/.ccdeck/ccdeck.py; exec ${py} ~/${rpath} mux`;
        // one probe; if the script isn't there (exit 99) upload it and go again
        const probe = await run('ssh', [...SSH_OPTS, target, `cd ~ && [ -f ${rpath} ] && echo present || echo missing`]);
        if (probe.code !== 0) throw new Error((probe.err || 'ssh failed').trim().split('\n').pop());
        if (probe.out.includes('missing')) {
          const up = await run('ssh', [...SSH_OPTS, target,
            `mkdir -p ~/.ccdeck/bin && chmod 700 ~/.ccdeck && cat > ~/${rpath}.tmp && mv ~/${rpath}.tmp ~/${rpath}`], scriptBuf());
          if (up.code !== 0) throw new Error('deploy failed: ' + up.err.trim());
        }
        proc = spawn('ssh', [...SSH_OPTS, target, cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
      }
    } catch (e) {
      return this.fail(e.message);
    }
    this.proc = proc;
    this.synced = false;
    this.buf = Buffer.alloc(0);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    proc.stdout.on('data', (d) => this.onData(d));
    proc.stdin.on('error', () => {});
    proc.on('error', (e) => this.onExit(proc, String(e)));
    proc.on('close', (code) => this.onExit(proc, `transport exited (${code}) ${stderr.trim().split('\n').pop() || ''}`));
    try {
      this.info = await this.rpc('hello', {}, 15000);
      if (this.info.proto !== 1) throw new Error('remote protocol mismatch ' + this.info.proto);
      this.backoff = 1000;
      this.setState('up');
      // re-attach everything that was attached before the drop
      for (const [ch, a] of this.atts) this.doAttach(ch, a).catch(() => sendFrame(a.ws, 'C', a.att, Buffer.from('gone')));
    } catch (e) {
      try { proc.kill(); } catch {}
    }
  }

  fail(msg) {
    this.proc = null;
    for (const [, p] of this.pending) p.reject(new Error(msg));
    this.pending.clear();
    this.setState('down', msg);
    if (this.wanted) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    }
  }

  onExit(proc, msg) {
    if (this.proc !== proc) return;
    // tell browsers their terminals are temporarily disconnected (sessions are fine)
    for (const [, a] of this.atts) sendFrame(a.ws, 'C', a.att, Buffer.from('transport'));
    this.fail(msg);
  }

  disconnect() {
    this.wanted = false;
    clearTimeout(this.timer);
    if (this.proc) { const p = this.proc; this.proc = null; try { p.kill(); } catch {} }
    this.setState('idle');
  }

  send(t, ch, payload) {
    if (!this.proc) return;
    const hdr = Buffer.alloc(9);
    hdr.write(t, 0, 'latin1');
    hdr.writeUInt32BE(ch, 1);
    hdr.writeUInt32BE(payload.length, 5);
    this.proc.stdin.write(Buffer.concat([hdr, payload]));
  }

  rpc(op, args, timeout = 60000) {
    return new Promise((resolve, reject) => {
      if (!this.proc) return reject(new Error(`host ${this.name} not connected`));
      const id = ++this.rid;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('rpc timeout: ' + op)); }, timeout);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send('Q', id, Buffer.from(JSON.stringify({ op, args })));
    });
  }

  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    if (!this.synced) {
      const i = this.buf.indexOf(MUX_MAGIC);
      if (i < 0) { if (this.buf.length > 65536) this.buf = this.buf.subarray(-64); return; }
      this.buf = this.buf.subarray(i + MUX_MAGIC.length);
      this.synced = true;
    }
    while (this.buf.length >= 9) {
      const n = this.buf.readUInt32BE(5);
      if (this.buf.length < 9 + n) break;
      const t = String.fromCharCode(this.buf[0]);
      const ch = this.buf.readUInt32BE(1);
      const payload = this.buf.subarray(9, 9 + n);
      this.buf = this.buf.subarray(9 + n);
      if (t === 'A') {
        const p = this.pending.get(ch);
        if (p) {
          this.pending.delete(ch);
          const r = JSON.parse(payload.toString());
          r.ok ? p.resolve(r.result) : p.reject(new Error(r.error));
        }
      } else {
        const a = this.atts.get(ch);
        if (a) sendFrame(a.ws, t, a.att, payload);
      }
    }
  }

  async doAttach(ch, a) {
    await this.rpc('attach', { id: a.id, ch });
    this.send('R', ch, Buffer.from(JSON.stringify({ cols: a.cols, rows: a.rows, attach: true })));
  }

  async attach(ws, att, id, cols, rows) {
    const ch = this.nextCh++;
    const a = { ws, att, id, cols, rows };
    this.atts.set(ch, a);
    ws.atts.set(att, { host: this, ch });
    try { await this.doAttach(ch, a); }
    catch (e) { this.atts.delete(ch); ws.atts.delete(att); throw e; }
  }

  detach(ch) {
    this.atts.delete(ch);
    if (this.state === 'up') this.rpc('detach', { ch }).catch(() => {});
  }
}

const conns = new Map();
function conn(name) {
  let c = conns.get(name);
  if (!c) {
    const cfg = hostsCfg.find((h) => h.name === name);
    if (!cfg) throw new Error('unknown host ' + name);
    c = new HostConn(cfg);
    conns.set(name, c);
  }
  return c;
}

// --------------------------------------------------------------------------- browser side
const clients = new Set();
function broadcast(msg) { const s = JSON.stringify(msg); for (const ws of clients) if (ws.readyState === 1) ws.send(s); }
function sendFrame(ws, t, att, payload) {
  if (!ws || ws.readyState !== 1) return;
  const hdr = Buffer.alloc(5);
  hdr.write(t, 0, 'latin1');
  hdr.writeUInt32BE(att, 1);
  ws.send(Buffer.concat([hdr, payload]));
}

function hostList() {
  return hostsCfg.map((h) => (conns.get(h.name) ? conns.get(h.name).status() : { name: h.name, target: h.target, state: 'idle' }));
}

function waitUp(c, ms = 30000) {
  c.ensure();
  if (c.state === 'up') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (c.state === 'up') { clearInterval(iv); resolve(); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(c.error || 'connect timeout')); }
    }, 100);
  });
}

// ------------------------------------------------------------------------- self-update
// Releases are git tags (vX.Y.Z) on origin; `ccdeck update` moves this checkout to the newest
// one and restarts the server. Checked at start and every 6 hours.
const git = (...args) => new Promise((resolve) => execFile('git', ['-C', ROOT, ...args], { timeout: 60000 },
  (err, out) => resolve(err ? null : String(out).trim())));
const ver = { current: require(path.join(ROOT, 'package.json')).version, latest: null, available: false, git: false, checked: 0 };
async function checkUpdate() {
  ver.git = (await git('rev-parse', '--is-inside-work-tree')) === 'true';
  if (!ver.git) return ver;
  ver.current = (await git('describe', '--tags', '--always')) || ver.current;
  await git('fetch', '-q', '--tags', 'origin');
  const latest = ((await git('tag', '-l', 'v*', '--sort=-v:refname')) || '').split('\n')[0] || null;
  const was = ver.available;
  ver.latest = latest;
  ver.available = !!latest && (await git('merge-base', '--is-ancestor', latest, 'HEAD')) === null;
  ver.checked = Date.now();
  if (ver.available && !was) broadcast({ t: 'version', ...ver });
  return ver;
}
setTimeout(checkUpdate, 3000);
setInterval(checkUpdate, 6 * 3600 * 1000).unref();
function runUpdate() {
  fs.mkdirSync(CONF_DIR, { recursive: true });
  const log = fs.openSync(path.join(CONF_DIR, 'update.log'), 'a');
  fs.writeSync(log, `\n--- ${new Date().toISOString()} update from ${ver.current}\n`);
  // detached: the updater restarts this server and must outlive it
  spawn(path.join(ROOT, 'bin', 'ccdeck'), ['update'], { detached: true, stdio: ['ignore', log, log] }).unref();
}

async function handleMsg(ws, m) {
  const reply = (body) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'res', id: m.id, ...body }));
  try {
    switch (m.t) {
      case 'hosts':
        return reply({ ok: true, result: { hosts: hostList(), sshHosts: sshConfigHosts() } });
      case 'addHost': {
        const name = String(m.name || '').trim(), target = String(m.target || '').trim();
        if (!name || !target || !/^[\w.@:-]+$/.test(target)) throw new Error('bad host');
        if (hostsCfg.some((h) => h.name === name)) throw new Error('host exists');
        hostsCfg.push({ name, target }); saveHosts(hostsCfg);
        broadcast({ t: 'hostsChanged' });
        return reply({ ok: true });
      }
      case 'removeHost': {
        const c = conns.get(m.name); if (c) { c.disconnect(); conns.delete(m.name); }
        hostsCfg = hostsCfg.filter((h) => h.name !== m.name); saveHosts(hostsCfg);
        broadcast({ t: 'hostsChanged' });
        return reply({ ok: true });
      }
      case 'version':
        if (m.check || !ver.checked) await checkUpdate();
        return reply({ ok: true, result: ver });
      case 'update':
        if (!ver.git) throw new Error('this install is not a git checkout');
        runUpdate();
        return reply({ ok: true });
      case 'connect': { const c = conn(m.host); await waitUp(c); return reply({ ok: true, result: c.status() }); }
      case 'disconnectHost': { conn(m.host).disconnect(); return reply({ ok: true }); }
      case 'rpc': {
        const c = conn(m.host); await waitUp(c);
        return reply({ ok: true, result: await c.rpc(m.op, m.args || {}) });
      }
      case 'attach': {
        const c = conn(m.host); await waitUp(c);
        await c.attach(ws, m.att, m.session, m.cols, m.rows);
        return reply({ ok: true });
      }
      case 'detach': {
        const a = ws.atts.get(m.att);
        if (a) { ws.atts.delete(m.att); a.host.detach(a.ch); }
        return reply({ ok: true });
      }
      default: throw new Error('unknown message ' + m.t);
    }
  } catch (e) {
    reply({ ok: false, error: e.message });
  }
}

function onBinary(ws, buf) {
  if (buf.length < 5) return;
  const t = String.fromCharCode(buf[0]);
  const att = buf.readUInt32BE(1);
  const a = ws.atts.get(att);
  if (!a || !'DRK'.includes(t)) return;
  let payload = buf.subarray(5);
  if (t === 'R') {
    const r = JSON.parse(payload.toString());
    const at = a.host.atts.get(a.ch);
    if (at) { at.cols = r.cols; at.rows = r.rows; }
  }
  a.host.send(t, a.ch, payload);
}

// --------------------------------------------------------------------------- http
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.png': 'image/png', '.map': 'application/json',
  '.webmanifest': 'application/manifest+json' };
// fetched by the browser without credentials when installing as an app; nothing secret in them
const PUBLIC = /^\/(manifest\.webmanifest|icons\/[\w.-]+\.png)$/;
const STATIC = [
  ['/vendor/xterm/', path.join(ROOT, 'node_modules/@xterm/xterm/')],
  ['/vendor/xterm-fit/', path.join(ROOT, 'node_modules/@xterm/addon-fit/lib/')],
  ['/vendor/xterm-links/', path.join(ROOT, 'node_modules/@xterm/addon-web-links/lib/')],
  ['/vendor/xterm-unicode/', path.join(ROOT, 'node_modules/@xterm/addon-unicode11/lib/')],
  ['/vendor/monaco/', path.join(ROOT, 'node_modules/monaco-editor/min/')],
  ['/vendor/marked/', path.join(ROOT, 'node_modules/marked/lib/')],
  ['/vendor/dompurify/', path.join(ROOT, 'node_modules/dompurify/dist/')],
  ['/vendor/mermaid/', path.join(ROOT, 'node_modules/mermaid/dist/')],
  ['/', path.join(ROOT, 'web/')],
];

function cookieToken(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)ccdeck=([a-f0-9]+)/);
  return m && m[1];
}
function safeEq(a, b) { return a && b && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); }
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${BIND}:${PORT}`);
  const qt = url.searchParams.get('t');
  if (qt && safeEq(qt, TOKEN)) {
    res.writeHead(302, { 'Set-Cookie': `ccdeck=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, Location: '/' });
    return res.end();
  }
  if (!PUBLIC.test(url.pathname) && !safeEq(cookieToken(req), TOKEN)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('ccdeck: open the URL printed by `ccdeck url` (it carries the access token).\n');
  }
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  for (const [prefix, dir] of STATIC) {
    if (!p.startsWith(prefix)) continue;
    const file = path.resolve(dir, '.' + p.slice(prefix.length - 1));
    if (!file.startsWith(dir)) break;
    return fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 200 * 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  if (!ORIGINS.has(req.headers.origin) || !safeEq(cookieToken(req), TOKEN)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.atts = new Map();
    clients.add(ws);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return onBinary(ws, data);
      let m; try { m = JSON.parse(data.toString()); } catch { return; }
      handleMsg(ws, m);
    });
    ws.on('close', () => {
      clients.delete(ws);
      for (const [, a] of ws.atts) a.host.detach(a.ch);
      ws.atts.clear();
    });
  });
});

server.listen(PORT, BIND, () => {
  console.log(`ccdeck listening on http://${BIND}:${PORT}/?t=${TOKEN}`);
});
process.on('uncaughtException', (e) => console.error('uncaught', e));
