import sys, time, os, json
sys.path.insert(0, os.path.dirname(__file__)); from mux_test import M
SP = os.environ['SP']; m = M()
# 1) big paste
out = SP + '/bigpaste.txt'
s = m.rpc('new', cwd='/tmp', cmd="stty -echo; cat > " + out, name='paste')
m.rpc('attach', id=s['id'], ch=1); time.sleep(0.8)
payload = (b'0123456789abcdef' * 64 + b'\n') * 195  # ~200 KB
for i in range(0, len(payload), 32768): m.send(b'D', 1, payload[i:i+32768])
time.sleep(4); m.send(b'D', 1, b'\x04'); time.sleep(1)
got = os.path.getsize(out); print('big paste: sent', len(payload), 'file has', got, 'OK' if got == len(payload) else 'MISMATCH')
m.rpc('remove', id=s['id'])
# 2) mode tracking after ring wrap (ring shrunk via CCDECK_RING=20000)
s = m.rpc('new', cwd='/tmp', cmd="printf '\\033[?2004h\\033[?1h\\033='; head -c 300000 /dev/zero | tr '\\0' x; sleep 30", name='modes')
time.sleep(2); m.rpc('attach', id=s['id'], ch=2); time.sleep(1)
d = b''.join(f[2] for f in m.frames if f[1] == 2 and f[0] == b'D')
print('replay bytes', len(d), '| bracketed-paste restored:', b'\x1b[?2004h' in d, '| app-cursor:', b'\x1b[?1h' in d, '| keypad:', d.endswith(b'\x1b='))
m.rpc('remove', id=s['id'])
