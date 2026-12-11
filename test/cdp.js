// tiny CDP driver: node test/cdp.js URL out.png [jsToEvalAfterLoad...]
const { spawn } = require('child_process'); const WebSocket = require('ws'); const fs = require('fs');
const [url, png, ...evals] = process.argv.slice(2);
const prof = process.env.SP + '/chrome-prof';
const ch = spawn('google-chrome', ['--headless=new', '--remote-debugging-port=9333', '--user-data-dir=' + prof, '--window-size=1500,900', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  let tgt; for (let i = 0; i < 50 && !tgt; i++) { await sleep(200); try { tgt = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((t) => t.type === 'page'); } catch {} }
  const ws = new WebSocket(tgt.webSocketDebuggerUrl); await new Promise((r) => ws.on('open', r));
  let id = 0; const pend = new Map();
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.id) { pend.get(m.id)?.(m); pend.delete(m.id); }
    else if (m.method === 'Runtime.consoleAPICalled') console.log('console.' + m.params.type, m.params.args.map((a) => a.value ?? a.description).join(' '));
    else if (m.method === 'Runtime.exceptionThrown') console.log('EXCEPTION', m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === 'Log.entryAdded' && m.params.entry.level !== 'verbose') console.log('log.' + m.params.entry.level, m.params.entry.text, m.params.entry.url || ''); });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Page.navigate', { url }); await sleep(3000);
  for (const e of evals) {
    if (e.startsWith('click:')) { const [x, y] = e.slice(6).split(',').map(Number); for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); continue; }
    if (e === 'clickw:') { // click at window.__click = [x, y] (real mouse input)
      const r = await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__click)', returnByValue: true });
      const [x, y] = JSON.parse(r.result.result.value);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }); await sleep(300);
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
      continue;
    }
    if (e === 'installability') { const r = await send('Page.getInstallabilityErrors'); console.log('eval>', JSON.stringify(r.result)); continue; }
    if (e.startsWith('drag:')) { // drag:x1,y1,x2,y2 — real mouse input, in steps
      let [x1, y1, x2, y2] = e.slice(5).split(',').map(Number);
      if (e === 'drag:') { const r = await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__drag)', returnByValue: true }); [x1, y1, x2, y2] = JSON.parse(r.result.result.value); }
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1 });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1 }); await sleep(100);
      for (let i = 1; i <= 12; i++) { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1 + (x2 - x1) * i / 12, y: y1 + (y2 - y1) * i / 12, button: 'left', buttons: 1 }); await sleep(80); }
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 }); continue;
    }
    if (e.startsWith('type:')) { for (const ch of e.slice(5)) { await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }); await sleep(40); } continue; }
    if (e.startsWith('sleep:')) { await sleep(+e.slice(6)); continue; } const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); console.log('eval>', JSON.stringify(r.result?.result?.value ?? r.result?.exceptionDetails?.exception?.description).slice(0, 600)); }
  const s = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(png, Buffer.from(s.result.data, 'base64'));
  ws.close(); ch.kill(); process.exit(0);
})();
