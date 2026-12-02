import sys, time, os, json, signal
sys.path.insert(0, os.path.dirname(__file__)); from mux_test import M
m = M(); print('hello', m.rpc('hello'))
s = m.rpc('new', cwd='/tmp', cmd='i=0; while true; do i=$((i+1)); echo tick $i; sleep 0.3; done', name='ticker')
sid = s['id']; print('new', sid, s['state'])
m.rpc('attach', id=sid, ch=1); m.send(b'R', 1, json.dumps({'cols':80,'rows':24,'attach':True}).encode())
time.sleep(1.5); print('kinds1', m.kinds(1)[:4]); a = m.out(1); print('out1 tail', a[-40:])
m.p.kill(); m.p.wait(); print('-- mux killed (simulates ssh drop) --'); time.sleep(1.5)
m2 = M(); print('list', [(x['id'], x['state']) for x in m2.rpc('list')])
m2.rpc('attach', id=sid, ch=7); time.sleep(0.8)
b = m2.out(7); print('replay contains early ticks:', b'tick 1\r\n' in b, 'kinds', sorted(set(m2.kinds(7))))
print('out2 tail', b[-40:])
m2.send(b'K', 7, b''); time.sleep(0.6); print('after kill kinds', m2.kinds(7)[-3:], [(x['id'], x['state'], x.get('exit_code')) for x in m2.rpc('list')])
m2.rpc('remove', id=sid); print('after remove', m2.rpc('list'))
