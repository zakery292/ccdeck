const WebSocket = require('ws');
const fs = require('fs'), os = require('os');
const PORT = process.env.CCDECK_PORT;
const TOKEN = fs.readFileSync(os.homedir() + '/.config/ccdeck/token', 'utf8').trim();
const mk = (origin) => new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Cookie: 'ccdeck=' + TOKEN, Origin: origin } });
const open = (ws) => new Promise((r, j) => { ws.on('open', r); ws.on('error', j); ws.on('unexpected-response', (q, res) => j(new Error('HTTP ' + res.statusCode))); });
function client(ws) {
  let id = 0; const pend = new Map(); const out = {};
  ws.on('message', (d, bin) => {
    if (bin) { const t = String.fromCharCode(d[0]); const att = d.readUInt32BE(1); (out[att] ||= []).push([t, d.subarray(5)]); return; }
    const m = JSON.parse(d); if (m.t === 'res') { const p = pend.get(m.id); pend.delete(m.id); m.ok ? p[0](m.result) : p[1](new Error(m.error)); }
  });
  return { out, call: (m) => new Promise((a, b) => { const i = ++id; pend.set(i, [a, b]); ws.send(JSON.stringify({ ...m, id: i })); }),
    frame: (t, att, s) => { const b = Buffer.concat([Buffer.from([t.charCodeAt(0), 0, 0, 0, 0]), Buffer.from(s)]); b.writeUInt32BE(att, 1); ws.send(b); } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const mode = process.argv[2];
  try { await open(mk('http://evil.example')); console.log('FAIL: bad origin accepted'); } catch (e) { console.log('bad origin rejected:', e.message); }
  const ws = mk(`http://127.0.0.1:${PORT}`); await open(ws); const c = client(ws);
  console.log('hosts', JSON.stringify((await c.call({ t: 'hosts' })).hosts));
  if (mode === 'start') {
    const s = await c.call({ t: 'rpc', host: 'local', op: 'new', args: { cwd: '/tmp', cmd: 'i=0; while true; do i=$((i+1)); echo e2e $i; sleep 0.2; done', name: 'e2e' } });
    fs.writeFileSync(process.env.SP + '/e2e_sid', s.id); console.log('started', s.id);
    await c.call({ t: 'attach', att: 5, host: 'local', session: s.id, cols: 80, rows: 24 });
    await sleep(1200); const d = Buffer.concat(c.out[5].filter((f) => f[0] === 'D').map((f) => f[1])).toString();
    console.log('frames', [...new Set(c.out[5].map((f) => f[0]))].join(''), 'tail', JSON.stringify(d.slice(-20)));
  } else {
    const sid = fs.readFileSync(process.env.SP + '/e2e_sid', 'utf8');
    const list = await c.call({ t: 'rpc', host: 'local', op: 'list' }); console.log('after server restart list:', list.map((x) => x.id + ':' + x.state));
    await c.call({ t: 'attach', att: 9, host: 'local', session: sid, cols: 80, rows: 24 }); await sleep(800);
    const d = Buffer.concat(c.out[9].filter((f) => f[0] === 'D').map((f) => f[1])).toString();
    console.log('replay has e2e 1:', d.includes('e2e 1\r\n'), 'tail', JSON.stringify(d.slice(-20)));
    c.frame('D', 9, 'x'); // input path
    console.log('ls', (await c.call({ t: 'rpc', host: 'local', op: 'ls', args: { path: '/home/zak/ccdeck' } })).items.map((i) => i.name).join(','));
    await c.call({ t: 'rpc', host: 'local', op: 'remove', args: { id: sid } }); console.log('removed');
  }
  ws.close(); process.exit(0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
