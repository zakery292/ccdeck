import json, struct, subprocess, sys, time, os, threading
SCRIPT = os.path.join(os.path.dirname(__file__), '..', 'remote', 'ccdeck.py')
class M:
    def __init__(s):
        s.p = subprocess.Popen([sys.executable, SCRIPT, 'mux'], stdin=subprocess.PIPE, stdout=subprocess.PIPE); assert s.p.stdout.read(14) == b'\x00CCDECK-MUX-1\x00'
        s.rid = 0; s.frames = []; s.lock = threading.Lock()
        threading.Thread(target=s.reader, daemon=True).start()
    def reader(s):
        while True:
            h = s.p.stdout.read(9)
            if len(h) < 9: return
            t = h[:1]; ch, n = struct.unpack('>II', h[1:]); pl = s.p.stdout.read(n)
            with s.lock: s.frames.append((t, ch, pl))
    def send(s, t, ch, pl):
        s.p.stdin.write(t + struct.pack('>II', ch, len(pl)) + pl); s.p.stdin.flush()
    def rpc(s, op, **a):
        s.rid += 1; rid = s.rid
        s.send(b'Q', rid, json.dumps({'op': op, 'args': a}).encode())
        for _ in range(200):
            with s.lock:
                for f in s.frames:
                    if f[0] == b'A' and f[1] == rid:
                        s.frames.remove(f); r = json.loads(f[2])
                        if not r['ok']: raise RuntimeError(r['error'])
                        return r['result']
            time.sleep(0.02)
        raise TimeoutError(op)
    def out(s, ch):
        with s.lock:
            return b''.join(f[2] for f in s.frames if f[1] == ch and f[0] == b'D')
    def kinds(s, ch):
        with s.lock: return [f[0] for f in s.frames if f[1] == ch]
