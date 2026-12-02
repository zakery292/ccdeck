import sys, time, os, json, re, zlib, struct
sys.path.insert(0, os.path.dirname(__file__)); from mux_test import M
def png(path):
    w=h=32; raw=b''.join(b'\x00'+bytes([255,0,0]*w) for _ in range(h))
    def ch(t,d): return struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
    open(path,'wb').write(b'\x89PNG\r\n\x1a\n'+ch(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))+ch(b'IDAT',zlib.compress(raw))+ch(b'IEND',b''))
def clean(b): return re.sub(r'\x1b\[[0-9;?<>=]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-Z]|\x1b[=>78]', '', b.decode('utf8','replace'))
if __name__ != "__main__": raise SystemExit
m = M()
up = m.rpc('upload', name='red.png', b64=__import__('base64').b64encode(open(png('/tmp/claude-1000/-home-zak/61b9b958-0bcc-4450-aae4-4c15227c5e73/scratchpad/red.png') or '/tmp/claude-1000/-home-zak/61b9b958-0bcc-4450-aae4-4c15227c5e73/scratchpad/red.png','rb').read()).decode())
print('uploaded', up)
s = m.rpc('new', cwd=os.path.expanduser('~/ccdeck'), cmd='claude', name='imgtest')
m.rpc('attach', id=s['id'], ch=1); m.send(b'R',1,json.dumps({'cols':120,'rows':40,'attach':True}).encode())
time.sleep(8); t = clean(m.out(1)); print('---screen1---\n', t[-1500:])
if 'trust' in t.lower():
    m.send(b'D',1,b'\x1b[B'); time.sleep(0.5); m.send(b'D',1,b'\r'); time.sleep(6); print('---after trust---', clean(m.out(1))[-600:])
n0 = len(m.out(1))
m.send(b'D',1,b'\x1b[200~'+up['path'].encode()+b'\x1b[201~'); time.sleep(3)
t2 = clean(m.out(1)[n0:]); print('---after paste---\n', t2[-1200:]); print('IMAGE ATTACHED:', '[Image' in t2)
open(os.path.join(os.path.dirname(__file__),'last_sid'),'w').write(s['id'])
