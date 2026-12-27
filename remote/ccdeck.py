#!/usr/bin/env python3
"""ccdeck remote agent — persistent PTY sessions that outlive SSH, editors and clients.

Single file, stdlib only, Python 3.8+ (macOS system python 3.9 included).

  ccdeck.py mux              framed stdio multiplexer used by the ccdeck client (over ssh)
  ccdeck.py holder <id>      (internal) one detached process per session, owns the PTY
  ccdeck.py ls               list sessions (human readable)
  ccdeck.py new [cwd] [cmd]  start a session (default cmd: claude)
  ccdeck.py attach <id>      plain attach from a terminal (Ctrl-\\ to detach)
  ccdeck.py rm <id>...       kill + remove sessions
  ccdeck.py revive-all       restart every session the last reboot killed (run at boot)
  ccdeck.py boot-hook [install|remove|status]
                             the at-boot revive-all hook (cron @reboot on Linux, a login
                             LaunchAgent on macOS); the mux installs it on every connect
                             unless ~/.ccdeck/no-boot-revive exists

Each session is one fully-detached "holder" process (setsid + double fork, stdio on
/dev/null). It owns the PTY, always drains it into a ring buffer, and serves clients on
a unix socket. Nothing else needs to stay alive: ssh, the mux, the client and this file
can all die / be upgraded and the session keeps running.

Holder wire protocol (unix socket), PROTO=1, frames: type(1 byte) len(u32 BE) payload
  holder -> client: H hello(json)  D output  Z replay-complete  E exited(json)
  client -> holder: D input  R resize(json {cols,rows})  K kill
Mux wire protocol (stdio): type(1) ch(u32) len(u32) payload
  Q rpc request (ch = request id, json)   A rpc answer (json)
  H D Z E R K   passthrough of holder frames for attachment channel ch
  C             channel closed
"""
import base64
import errno
import fcntl
import json
import os
import pty
import pwd
import re
import traceback
import select
import shlex
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import termios
import threading
import time

PROTO = 1
MUX_MAGIC = b"\x00CCDECK-MUX-1\x00"
VERSION = "0.1.0"
BASE = os.environ.get("CCDECK_HOME") or os.path.expanduser("~/.ccdeck")
SDIR = os.path.join(BASE, "s")
UPLOADS = os.path.join(BASE, "uploads")
RING_MAX = int(os.environ.get("CCDECK_RING") or 4 * 1024 * 1024)
INPUT_MAX = 64 * 1024 * 1024
# DEC private modes that change how the *client* terminal encodes input. They are tracked and
# re-sent after a replay, because once the ring wraps the original set sequences are gone.
INPUT_MODES = {1, 9, 25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 2004}
MODE_RE = re.compile(rb"\x1b\[\?([0-9;]+)([hl])|\x1b([=>])")
CLIENT_OUT_MAX = 16 * 1024 * 1024


def ensure_dirs():
    for d in (BASE, SDIR, UPLOADS):
        os.makedirs(d, exist_ok=True)
    os.chmod(BASE, 0o700)


def sock_path(sid):
    return os.path.join(SDIR, sid + ".sock")


def meta_path(sid):
    return os.path.join(SDIR, sid + ".json")


def read_meta(sid):
    try:
        with open(meta_path(sid)) as f:
            return json.load(f)
    except Exception:
        return None


def write_meta(sid, meta):
    tmp = meta_path(sid) + ".tmp"
    with open(tmp, "w") as f:
        json.dump(meta, f)
    os.replace(tmp, meta_path(sid))


def pack(t, payload):
    return t + struct.pack(">I", len(payload)) + payload


def recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def read_frame(sock):
    hdr = recv_exact(sock, 5)
    if hdr is None:
        return None, None
    t = hdr[:1]
    (n,) = struct.unpack(">I", hdr[1:])
    payload = recv_exact(sock, n) if n else b""
    if payload is None:
        return None, None
    return t, payload


def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError as e:
        return e.errno == errno.EPERM


def set_winsize(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def default_locale(env):
    if not env.get("LANG") and not env.get("LC_ALL"):
        env["LANG"] = "en_US.UTF-8" if sys.platform == "darwin" else "C.UTF-8"


# ----------------------------------------------------------------------------- holder

class Holder:
    def __init__(self, sid):
        self.sid = sid
        self.meta = read_meta(sid)
        self.ring = bytearray()
        self.clients = {}  # sock -> {"out": bytearray, "buf": bytearray}
        self.exited = None
        self.cols = int(self.meta.get("cols") or 120)
        self.rows = int(self.meta.get("rows") or 36)
        self.nudge_at = None
        self.inq = bytearray()
        self.modes = {}
        self.keypad = None
        self.mode_tail = b""

    def track_modes(self, data):
        buf = self.mode_tail + data
        for m in MODE_RE.finditer(buf):
            if m.group(3):
                self.keypad = m.group(3)
                continue
            on = m.group(2) == b"h"
            for n in m.group(1).split(b";"):
                if n.isdigit() and int(n) in INPUT_MODES:
                    self.modes[int(n)] = on
        self.mode_tail = buf[-24:]

    def mode_state(self):
        out = b"".join(b"\x1b[?%d%s" % (n, b"h" if on else b"l") for n, on in sorted(self.modes.items()))
        if self.keypad:
            out += b"\x1b" + self.keypad
        return out

    def spawn(self):
        m = self.meta
        cwd = os.path.expanduser(m.get("cwd") or "~")
        if not os.path.isdir(cwd):
            cwd = os.path.expanduser("~")
        shell = os.environ.get("SHELL") or "/bin/sh"
        cmd = m.get("run_cmd") or m.get("cmd") or ""
        pid, fd = pty.fork()
        if pid == 0:
            try:
                os.chdir(cwd)
                env = dict(os.environ)
                env["TERM"] = "xterm-256color"
                env["COLORTERM"] = "truecolor"
                env["CCDECK_SESSION"] = self.sid
                env.pop("SSH_TTY", None)
                for k in list(env):  # don't leak a parent Claude Code's markers into ours
                    if k == "CLAUDECODE" or k.startswith("CLAUDE_CODE_"):
                        env.pop(k, None)
                default_locale(env)
                if cmd:
                    # login + interactive shell so nvm / ~/.local/bin / rc PATH tweaks apply
                    argv = [shell, "-l", "-i", "-c", cmd]
                else:
                    argv = [shell, "-l"]
                os.execvpe(argv[0], argv, env)
            except Exception as e:
                os.write(2, ("ccdeck: exec failed: %s\r\n" % e).encode())
            os._exit(127)
        self.pid = pid
        self.fd = fd
        set_winsize(fd, self.cols, self.rows)
        fl = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
        m["child_pid"] = pid
        m["holder_pid"] = os.getpid()
        m["boot_id"] = boot_id()
        m["state"] = "running"
        write_meta(self.sid, m)

    def broadcast(self, frame):
        dead = []
        for s, c in self.clients.items():
            c["out"] += frame
            if len(c["out"]) > CLIENT_OUT_MAX:
                dead.append(s)
        for s in dead:
            self.drop(s)

    def drop(self, s):
        self.clients.pop(s, None)
        try:
            s.close()
        except OSError:
            pass

    def on_output(self, data):
        self.track_modes(data)
        self.ring += data
        if len(self.ring) > RING_MAX:
            del self.ring[: len(self.ring) - RING_MAX]
        self.broadcast(pack(b"D", data))

    def on_child_exit(self):
        code = None
        try:
            _, status = os.waitpid(self.pid, 0)
            if os.WIFEXITED(status):
                code = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                code = 128 + os.WTERMSIG(status)
        except ChildProcessError:
            pass
        self.exited = {"code": code, "at": time.time()}
        try:
            os.close(self.fd)
        except OSError:
            pass
        self.fd = None
        self.meta = read_meta(self.sid) or self.meta  # keep renames
        self.meta["state"] = "exited"
        self.meta["exit_code"] = code
        self.meta["exited_at"] = self.exited["at"]
        write_meta(self.sid, self.meta)
        self.broadcast(pack(b"E", json.dumps(self.exited).encode()))

    def accept(self, lsock):
        s, _ = lsock.accept()
        s.setblocking(False)
        c = {"out": bytearray(), "buf": bytearray()}
        hello = {
            "proto": PROTO, "version": VERSION, "id": self.sid,
            "name": self.meta.get("name"), "cwd": self.meta.get("cwd"),
            "cmd": self.meta.get("cmd"), "exited": self.exited,
        }
        c["out"] += pack(b"H", json.dumps(hello).encode())
        c["out"] += pack(b"D", bytes(self.ring) + self.mode_state())
        c["out"] += pack(b"Z", b"")
        if self.exited:
            c["out"] += pack(b"E", json.dumps(self.exited).encode())
        self.clients[s] = c

    def on_client_frame(self, s, t, payload):
        if t == b"D":
            # queued: the pty input buffer is small and non-blocking, big pastes need draining
            if self.fd is not None and len(self.inq) < INPUT_MAX:
                self.inq += payload
        elif t == b"R":
            try:
                d = json.loads(payload.decode())
                cols, rows = max(2, int(d["cols"])), max(2, int(d["rows"]))
            except Exception:
                return
            first = bool(d.get("attach"))
            self.cols, self.rows = cols, rows
            if self.fd is not None:
                if first:
                    # force a full redraw for the newly attached client: jiggle the size
                    set_winsize(self.fd, max(2, cols - 1), rows)
                    self.nudge_at = time.time() + 0.08
                else:
                    set_winsize(self.fd, cols, rows)
            self.meta["cols"], self.meta["rows"] = cols, rows
        elif t == b"K":
            self.kill()

    def kill(self):
        if self.fd is not None and self.pid:
            for sig in (signal.SIGHUP, signal.SIGTERM):
                try:
                    os.killpg(self.pid, sig)
                except OSError:
                    pass
        else:
            self.shutdown()

    def shutdown(self):
        for p in (sock_path(self.sid), meta_path(self.sid)):
            try:
                os.unlink(p)
            except OSError:
                pass
        os._exit(0)

    def log(self, msg):
        try:
            with open(os.path.join(SDIR, self.sid + ".log"), "a") as f:
                f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
        except OSError:
            pass

    def run(self):
        try:
            self._run()
        except Exception:
            self.log("fatal:\n" + traceback.format_exc())
            raise

    def _run(self):
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)
        # SIGTERM is what a shutdown sends every process: keep the record so the session comes
        # back after the reboot. Removing a session is SIGUSR1 (remove_session cleans up too).
        signal.signal(signal.SIGTERM, lambda *a: self.term_and_exit())
        signal.signal(signal.SIGUSR1, lambda *a: self.kill_and_exit())
        self.spawn()
        sp = sock_path(self.sid)
        try:
            os.unlink(sp)
        except OSError:
            pass
        lsock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        old = os.umask(0o077)
        lsock.bind(sp)
        os.umask(old)
        lsock.listen(16)
        lsock.setblocking(False)
        self.lsock, self.sock_ino = lsock, os.stat(sp).st_ino
        self.heal_at = time.time() + 5
        errors = 0
        while True:
            try:
                if time.time() >= self.heal_at:
                    self.heal_at = time.time() + 5
                    self.heal()
                self.step(self.lsock)
                errors = 0
            except Exception:
                # never let a bug kill the session: log and carry on
                errors += 1
                self.log("loop error:\n" + traceback.format_exc())
                time.sleep(min(1.0, 0.05 * errors))

    def heal(self):
        """A running holder must stay reachable. If our socket or metadata vanished (deleted by
        mistake, or by an old client) put them back. If another holder took the socket for this
        id, leave it: we are a duplicate, listed as such by list_sessions."""
        sp = sock_path(self.sid)
        try:
            if os.stat(sp).st_ino != self.sock_ino:
                return
        except FileNotFoundError:
            ls = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            old = os.umask(0o077)
            try:
                ls.bind(sp)
            finally:
                os.umask(old)
            ls.listen(16)
            ls.setblocking(False)
            try:
                self.lsock.close()
            except OSError:
                pass
            self.lsock, self.sock_ino = ls, os.stat(sp).st_ino
            self.log("socket was missing: re-created")
        if not os.path.exists(meta_path(self.sid)) and self.fd is not None:
            m = dict(self.meta)
            m.update(child_pid=self.pid, holder_pid=os.getpid(), boot_id=boot_id(), state="running")
            write_meta(self.sid, m)
            self.log("metadata was missing: re-written")

    def step(self, lsock):
        if True:
            rl = [lsock] + list(self.clients.keys())
            if self.fd is not None:
                rl.append(self.fd)
            wl = [s for s, c in self.clients.items() if c["out"]]
            if self.inq and self.fd is not None:
                wl.append(self.fd)
            timeout = 5.0  # wake now and then for heal()
            if self.nudge_at is not None:
                timeout = min(timeout, max(0, self.nudge_at - time.time()))
            try:
                r, w, _ = select.select(rl, wl, [], timeout)
            except InterruptedError:
                return
            if self.nudge_at is not None and time.time() >= self.nudge_at:
                self.nudge_at = None
                if self.fd is not None:
                    set_winsize(self.fd, self.cols, self.rows)
            for x in r:
                if x is lsock:
                    try:
                        self.accept(lsock)
                    except OSError:
                        pass
                elif x == self.fd:
                    try:
                        data = os.read(self.fd, 65536)
                    except OSError as e:
                        if e.errno in (errno.EAGAIN, errno.EINTR):
                            continue
                        data = b""
                    if data:
                        self.on_output(data)
                    else:
                        self.on_child_exit()
                elif x in self.clients:
                    c = self.clients[x]
                    try:
                        data = x.recv(65536)
                    except OSError as e:
                        if e.errno in (errno.EAGAIN, errno.EINTR):
                            continue
                        data = b""
                    if not data:
                        self.drop(x)
                        continue
                    c["buf"] += data
                    while len(c["buf"]) >= 5:
                        (n,) = struct.unpack(">I", bytes(c["buf"][1:5]))
                        if len(c["buf"]) < 5 + n:
                            break
                        t = bytes(c["buf"][:1])
                        payload = bytes(c["buf"][5:5 + n])
                        del c["buf"][:5 + n]
                        self.on_client_frame(x, t, payload)
            for x in w:
                if x == self.fd and self.fd is not None:
                    try:
                        n = os.write(self.fd, bytes(self.inq[:4096]))
                        del self.inq[:n]
                    except OSError as e:
                        if e.errno not in (errno.EAGAIN, errno.EINTR):
                            self.inq = bytearray()
                    continue
                c = self.clients.get(x)
                if not c:
                    continue
                try:
                    n = x.send(c["out"])
                    del c["out"][:n]
                except OSError as e:
                    if e.errno not in (errno.EAGAIN, errno.EINTR):
                        self.drop(x)

    def kill_and_exit(self):
        self.kill()
        self.shutdown()

    def term_and_exit(self):
        m = read_meta(self.sid)
        if m and m.get("holder_pid") == os.getpid():  # not if we are a hidden duplicate
            m["term_at"] = time.time()
            write_meta(self.sid, m)
        if self.fd is not None and self.pid:
            for sig in (signal.SIGHUP, signal.SIGTERM):
                try:
                    os.killpg(self.pid, sig)
                except OSError:
                    pass
        try:
            if os.stat(sock_path(self.sid)).st_ino == self.sock_ino:
                os.unlink(sock_path(self.sid))
        except (OSError, AttributeError):
            pass
        os._exit(0)


def daemonize_holder(sid):
    """Start a fully detached holder; return once its socket is up.

    Popen(start_new_session) avoids fork() in our (threaded) mux; the 'holder-bg'
    stage then forks once more so the holder is reparented to init, in its own session,
    with no inherited ssh stdio.
    """
    import subprocess
    subprocess.Popen([sys.executable, os.path.abspath(__file__), "holder-bg", sid],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True,
                     cwd="/").wait()
    sp = sock_path(sid)
    for _ in range(100):
        if os.path.exists(sp):
            return True
        time.sleep(0.05)
    return False


# ----------------------------------------------------------------------------- sessions

def new_id():
    return base64.b32encode(os.urandom(5)).decode().lower()[:6]


_BOOT = None


def holder_alive(m, sid=None):
    """True if this session's holder process is still running. A live pid alone is not enough
    after a reboot (pids get reused), so the process must also be a ccdeck holder for this id.
    Boot ids are only a fast path: they differ between environments on macOS when one side
    could not read kern.boottime, and must never by themselves declare a live holder dead."""
    hp = m.get("holder_pid")
    if not hp or not pid_alive(hp):
        return False
    b = m.get("boot_id")
    if b and b != "?" and boot_id() != "?" and b == boot_id():
        return True
    cmd = proc_cmdline(hp)
    if cmd is None:
        return b in (None, "?") or boot_id() == "?" or b == boot_id()
    return "holder" in cmd and (sid or m.get("id") or "") in cmd


def proc_cmdline(pid):
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            return f.read().replace(b"\0", b" ").decode("utf-8", "replace")
    except OSError:
        pass
    try:
        import subprocess
        r = subprocess.run(["/bin/ps", "-o", "command=", "-p", str(pid)], capture_output=True, text=True)
        return r.stdout.strip() if r.returncode == 0 else None
    except Exception:
        return None


def boot_id():
    """Identifies the current boot, so a reboot is detected even if a holder's pid got reused."""
    global _BOOT
    if _BOOT is None:
        try:
            with open("/proc/sys/kernel/random/boot_id") as f:
                _BOOT = f.read().strip()
        except OSError:
            try:
                import subprocess
                out = subprocess.run(["/usr/sbin/sysctl", "-n", "kern.boottime"], capture_output=True, text=True).stdout
                _BOOT = (re.search(r"sec = (\d+)", out) or re.search(r"(.+)", out or "?")).group(1)
            except Exception:
                _BOOT = "?"
    return _BOOT


def ppid_map():
    """pid -> parent pid for every process (Linux: /proc, elsewhere: ps)."""
    out = {}
    if os.path.isdir("/proc/self"):
        for d in os.listdir("/proc"):
            if d.isdigit():
                try:
                    with open("/proc/%s/stat" % d) as f:
                        st = f.read()
                    out[int(d)] = int(st[st.rindex(")") + 2:].split()[1])
                except (OSError, ValueError):
                    pass
        return out
    import subprocess
    try:
        txt = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return out
    for line in txt.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            out[int(parts[0])] = int(parts[1])
    return out


def claude_sessions_dir():
    return os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"), "sessions")


def track_claude(running):
    """Record which Claude Code conversation each running session is showing.

    Claude Code writes ~/.claude/sessions/<pid>.json with its current sessionId; the
    Claude process is our shell child or a descendant of it. Stored as meta
    claude_session so a session lost to a reboot can be resumed with --resume <id>.
    """
    if not running:
        return
    try:
        files = [f for f in os.listdir(claude_sessions_dir()) if f.endswith(".json")]
    except OSError:
        return
    found = {}
    pmap = None
    by_child = {m["child_pid"]: m for m in running if m.get("child_pid")}
    for fn in files:
        try:
            with open(os.path.join(claude_sessions_dir(), fn)) as f:
                d = json.load(f)
            pid, csid = int(d["pid"]), d["sessionId"]
        except Exception:
            continue
        if pmap is None:
            pmap = ppid_map()
        p, hops = pid, 0
        while p and p > 1 and hops < 12:
            if p in by_child:
                m = by_child[p]
                prev = found.get(m["id"])
                if not prev or d.get("updatedAt", 0) > prev[1]:
                    found[m["id"]] = (csid, d.get("updatedAt", 0))
                break
            p, hops = pmap.get(p), hops + 1
    for sid, (csid, _) in found.items():
        m = read_meta(sid)
        if m and m.get("claude_session") != csid:
            m["claude_session"] = csid
            write_meta(sid, m)
            for x in running:
                if x["id"] == sid:
                    x["claude_session"] = csid


CODEX_ID_RE = re.compile(r"(?:thread-writer-locks/|rollout-[^/]*-)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:lock|jsonl)$")


def codex_home():
    return os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")


def proc_names():
    """pid -> (ppid, short command name) for every process."""
    out = {}
    if os.path.isdir("/proc/self"):
        for d in os.listdir("/proc"):
            if d.isdigit():
                try:
                    with open("/proc/%s/stat" % d) as f:
                        st = f.read()
                    out[int(d)] = (int(st[st.rindex(")") + 2:].split()[1]), st[st.index("(") + 1:st.rindex(")")])
                except (OSError, ValueError):
                    pass
        return out
    import subprocess
    try:
        txt = subprocess.run(["/bin/ps", "-axo", "pid=,ppid=,comm="], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return out
    for line in txt.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            out[int(parts[0])] = (int(parts[1]), os.path.basename(parts[2]))
    return out


def open_files(pids):
    """Paths of the files the given processes hold open."""
    paths = []
    if os.path.isdir("/proc/self"):
        for pid in pids:
            try:
                for fd in os.listdir("/proc/%d/fd" % pid):
                    try:
                        paths.append(os.readlink("/proc/%d/fd/%s" % (pid, fd)))
                    except OSError:
                        pass
            except OSError:
                pass
        return paths
    import subprocess
    for lsof in ("/usr/sbin/lsof", "/usr/bin/lsof"):
        if os.path.exists(lsof):
            try:
                txt = subprocess.run([lsof, "-nP", "-Fn", "-p", ",".join(map(str, pids))],
                                     capture_output=True, text=True, timeout=10).stdout
            except Exception:
                return paths
            return [l[1:] for l in txt.splitlines() if l.startswith("n")]
    return paths


def track_codex(running):
    """Record which Codex conversation each running session is showing. Codex holds
    ~/.codex/thread-writer-locks/<id>.lock open for the thread it is writing; stored as
    meta codex_session so a lost session comes back with `codex resume <id>`."""
    if not running:
        return
    procs = proc_names()
    kids = {}
    for pid, (pp, _) in procs.items():
        kids.setdefault(pp, []).append(pid)
    for m in running:
        root = m.get("child_pid")
        if not root:
            continue
        stack, cx = [root], []
        while stack:
            p = stack.pop()
            if "codex" in procs.get(p, (0, ""))[1]:
                cx.append(p)
            stack.extend(kids.get(p, []))
        if not cx:
            continue
        best = None
        for path in open_files(cx):
            mm = CODEX_ID_RE.search(path)
            if mm:
                try:
                    t = os.path.getmtime(path)
                except OSError:
                    t = 0
                if not best or t > best[1]:
                    best = (mm.group(1), t)
        if best and m.get("codex_session") != best[0]:
            mt = read_meta(m["id"])
            if mt:
                mt["codex_session"] = best[0]
                write_meta(m["id"], mt)
            m["codex_session"] = best[0]


def has_codex_rollout(csid):
    import glob
    return bool(glob.glob(os.path.join(glob.escape(codex_home()), "sessions", "**", "rollout-*-" + glob.escape(csid) + ".jsonl"),
                          recursive=True))


def proc_cmdlines():
    """pid -> full command line, for this user's processes."""
    out = {}
    if os.path.isdir("/proc/self"):
        uid = os.getuid()
        for d in os.listdir("/proc"):
            if d.isdigit():
                try:
                    if os.stat("/proc/" + d).st_uid != uid:
                        continue
                    with open("/proc/%s/cmdline" % d, "rb") as f:
                        out[int(d)] = f.read().replace(b"\0", b" ").decode("utf-8", "replace").strip()
                except OSError:
                    pass
        return out
    import subprocess
    try:
        txt = subprocess.run(["/bin/ps", "-U", str(os.getuid()), "-o", "pid=,command="], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return out
    for line in txt.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) == 2 and parts[0].isdigit():
            out[int(parts[0])] = parts[1]
    return out


HOLDER_RE = re.compile(r"ccdeck[\w.-]*\.py holder(?:-bg)? ([a-z0-9]+)\s*$")


def hidden_holders(listed):
    """Holder processes ccdeck can't show: their metadata was deleted, or another holder
    replaced them for the same id. They still run their program; list them so they can be
    seen and stopped."""
    known = {m.get("holder_pid") for m in listed if m.get("state") != "lost"}
    names = {m["id"]: m.get("name") for m in listed}
    cmds = proc_cmdlines()
    kids = {}
    for pid, (pp, _) in proc_names().items():
        kids.setdefault(pp, []).append(pid)
    out = []
    for pid, cmd in cmds.items():
        mm = HOLDER_RE.search(cmd)
        if not mm or pid in known or pid == os.getpid():
            continue
        if kids.get(pid) is None:
            continue  # forking holder-bg parent, or a holder whose program already ended
        sid = mm.group(1)
        child = kids[pid][0]
        out.append({"id": "%s@%d" % (sid, pid), "sid": sid, "holder_pid": pid, "child_pid": child,
                    "name": names.get(sid) or sid, "cmd": cmds.get(child, ""), "state": "hidden",
                    "cwd": "", "created": 0})
    return out


def live_conversations():
    """Claude conversation id -> pids of live Claude processes showing it."""
    out = {}
    d = claude_sessions_dir()
    try:
        files = [f for f in os.listdir(d) if f.endswith(".json")]
    except OSError:
        return out
    for fn in files:
        try:
            with open(os.path.join(d, fn)) as f:
                j = json.load(f)
            pid = int(j["pid"])
        except Exception:
            continue
        if pid_alive(pid):
            out.setdefault(j["sessionId"], []).append(pid)
    return out


KEEP = os.path.join(SDIR, "keep")


def keep_path(sid):
    return os.path.join(KEEP, sid + ".json")


def sync_keep():
    """Holders from before v1.5.2 delete their record when a shutdown SIGTERMs them, so a reboot
    would forget every session. Keep a copy of each record; after a reboot (different boot id)
    put back the ones that vanished. One that vanished in this same boot was closed: drop it."""
    os.makedirs(KEEP, exist_ok=True)
    now_boot = boot_id()
    for fn in os.listdir(KEEP):
        sid = fn[:-5]
        if not fn.endswith(".json") or os.path.exists(meta_path(sid)):
            continue
        try:
            with open(keep_path(sid)) as f:
                k = json.load(f)
        except Exception:
            k = None
        kb = (k or {}).get("boot_id")
        if k and kb and kb != "?" and now_boot != "?" and kb != now_boot:
            k["restored"] = time.time()
            write_meta(sid, k)
        else:
            try:
                os.unlink(keep_path(sid))
            except OSError:
                pass
    for fn in os.listdir(SDIR):
        if not fn.endswith(".json"):
            continue
        sid = fn[:-5]
        try:
            with open(meta_path(sid), "rb") as f:
                cur = f.read()
            with open(keep_path(sid), "rb") as f:
                if f.read() == cur:
                    continue
        except FileNotFoundError:
            pass
        except OSError:
            continue
        if b'"holder_pid"' in cur:  # only records of sessions that actually started
            tmp = keep_path(sid) + ".tmp"
            with open(tmp, "wb") as f:
                f.write(cur)
            os.replace(tmp, keep_path(sid))


ORDER_FILE = os.path.join(BASE, "order.json")  # sidebar order, shared by every client of this host


def read_order():
    try:
        with open(ORDER_FILE) as f:
            o = json.load(f)
        return [x for x in o if isinstance(x, str)] if isinstance(o, list) else []
    except Exception:
        return []


def write_order(ids):
    tmp = ORDER_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump([x for x in ids if isinstance(x, str) and os.path.exists(meta_path(x))], f)
    os.replace(tmp, ORDER_FILE)


def list_sessions():
    try:
        sync_keep()
    except Exception:
        pass
    out = []
    for fn in sorted(os.listdir(SDIR)):
        if not fn.endswith(".json"):
            continue
        sid = fn[:-5]
        m = read_meta(sid)
        if not m:
            continue
        hp = m.get("holder_pid")
        if hp and not holder_alive(m, sid):
            m["state"] = "lost"  # holder gone (e.g. host rebooted)
        elif hp and m.get("boot_id") in (None, "?") and boot_id() != "?":
            m["boot_id"] = boot_id()  # holders started by older versions
            write_meta(sid, m)
        m["id"] = sid
        out.append(m)
    order = {sid: i for i, sid in enumerate(read_order())}
    out.sort(key=lambda m: (order.get(m["id"], len(order)), m.get("created", 0)))  # new ones go last
    for track in (track_claude, track_codex):
        try:
            track([m for m in out if m.get("state") == "running"])
        except Exception:
            pass
    try:
        hidden = hidden_holders(out)
        conv = live_conversations()
        for m in out + hidden:
            cs = m.get("claude_session")
            if m.get("state") == "running" and cs and len(conv.get(cs, [])) > 1:
                m["conv_open"] = len(conv[cs])  # the same conversation runs in other processes too
        out += hidden
    except Exception:
        pass
    return out


def has_transcript(csid):
    import glob
    base = os.path.dirname(claude_sessions_dir())
    return bool(glob.glob(os.path.join(glob.escape(base), "projects", "*", glob.escape(csid) + ".jsonl")))


def resume_cmd(cmd, csid):
    """`claude ...` -> `claude --resume <csid> ...`, dropping any resume/continue/session-id
    options the original command had. csid None = unknown (best guess: --continue);
    "" = known to have no conversation yet (start fresh)."""
    try:
        argv = shlex.split(cmd or "")
    except ValueError:
        return cmd
    if argv and argv[0] == "codex":
        return codex_resume_cmd(argv, csid)
    if not argv or argv[0] != "claude":
        return cmd
    rest, i = [], 1
    while i < len(argv):
        a = argv[i]
        if a in ("-c", "--continue", "--fork-session"):
            i += 1
        elif a in ("-r", "--resume"):
            i += 2 if i + 1 < len(argv) and not argv[i + 1].startswith("-") else 1
        elif a == "--session-id":
            i += 2
        elif a.startswith(("--resume=", "--session-id=")):
            i += 1
        else:
            rest.append(a)
            i += 1
    head = ["claude", "--resume", csid] if csid else ["claude"] if csid == "" else ["claude", "--continue"]
    return " ".join(shlex.quote(x) for x in head + rest)


def codex_resume_cmd(argv, csid):
    """`codex [resume ...] [opts]` -> `codex resume <csid> [opts]` (None: --last, the newest
    conversation in this folder; "": start fresh)."""
    rest = argv[1:]
    if rest and rest[0] in ("resume", "fork"):
        sub, rest, keep = rest[1:], [], False
        i = 0
        while i < len(sub):  # drop the session id / --last / --all / prompt, keep options
            a = sub[i]
            if a in ("--last", "--all"):
                pass
            elif a.startswith("-"):
                rest.append(a)
                if "=" not in a and i + 1 < len(sub) and not sub[i + 1].startswith("-") and a in (
                        "-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox", "-a",
                        "--ask-for-approval", "-C", "--cd", "--add-dir", "--enable", "--disable", "-i", "--image"):
                    rest.append(sub[i + 1])
                    i += 1
            i += 1
    head = ["codex", "resume", csid] if csid else ["codex"] if csid == "" else ["codex", "resume", "--last"]
    return " ".join(shlex.quote(x) for x in head + rest)


def revive_session(sid):
    """Restart a session whose holder is gone (host rebooted), under the same id.
    Claude sessions come back with --resume of the conversation they were showing."""
    ensure_dirs()
    with open(os.path.join(SDIR, sid + ".lock"), "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)  # two clients reviving at once
        m = read_meta(sid)
        if not m:
            raise RuntimeError("no such session")
        hp = m.get("holder_pid")
        if hp and holder_alive(m, sid):
            return m  # already alive
        if (m.get("cmd") or "").split()[:1] == ["codex"]:
            csid = m.get("codex_session")
            if csid and not has_codex_rollout(csid):
                csid = ""
        else:
            csid = m.get("claude_session")
            if csid and not has_transcript(csid):
                csid = ""  # Claude was open but nothing was said: nothing to resume
        m["run_cmd"] = resume_cmd(m.get("cmd") or "", csid)
        check_not_open(m["run_cmd"])
        for k in ("holder_pid", "child_pid", "exit_code", "exited_at", "boot_id"):
            m.pop(k, None)
        m["state"] = "starting"
        m["revived"] = time.time()
        write_meta(sid, m)
        try:
            os.unlink(sock_path(sid))  # stale socket from the dead holder
        except OSError:
            pass
        if not daemonize_holder(sid):
            raise RuntimeError("holder failed to start")
        return read_meta(sid) or m


def resumed_conversation(cmd):
    """The conversation id `claude --resume <id>` / `codex resume <id>` names, if any."""
    try:
        argv = shlex.split(cmd or "")
    except ValueError:
        return None
    for i, a in enumerate(argv[:-1]):
        if argv[0] == "claude" and a in ("-r", "--resume") and re.match(r"^[0-9a-f-]{36}$", argv[i + 1]):
            return argv[i + 1]
    for a in argv:
        if a.startswith("--resume=") and re.match(r"^[0-9a-f-]{36}$", a[9:]):
            return a[9:]
    return None


def check_not_open(cmd):
    cs = resumed_conversation(cmd)
    pids = live_conversations().get(cs, []) if cs else []
    if pids:
        raise RuntimeError("that Claude conversation is already open (pid %s). Two copies would both write "
                           "to it; use the session that has it, or stop that one first" % ", ".join(map(str, pids)))


def create_session(name=None, cwd=None, cmd=None, cols=120, rows=36):
    ensure_dirs()
    check_not_open(cmd)
    sid = new_id()
    cwd = os.path.expanduser(cwd or "~")
    meta = {
        "id": sid, "name": name or os.path.basename(cwd.rstrip("/")) or "~",
        "cwd": cwd, "cmd": cmd if cmd is not None else "claude",
        "cols": cols, "rows": rows, "created": time.time(), "state": "starting",
        "proto": PROTO,
    }
    write_meta(sid, meta)
    if not daemonize_holder(sid):
        raise RuntimeError("holder failed to start")
    return read_meta(sid) or meta


def remove_session(sid):
    if "@" in sid:  # a hidden holder: stop that process only, after checking what it is
        base, pid = sid.split("@", 1)
        pid = int(pid)
        mm = HOLDER_RE.search(proc_cmdline(pid) or "")
        if not mm or mm.group(1) != base:
            raise RuntimeError("process %d is not a ccdeck holder for %s" % (pid, base))
        os.kill(pid, signal.SIGTERM)
        return True
    m = read_meta(sid)
    if m and m.get("holder_pid") and holder_alive(m, sid):
        try:
            os.kill(m["holder_pid"], signal.SIGUSR1)
        except OSError:
            pass
        time.sleep(0.2)
    for p in (sock_path(sid), meta_path(sid), keep_path(sid), os.path.join(SDIR, sid + ".lock"), os.path.join(SDIR, sid + ".size")):
        try:
            os.unlink(p)
        except OSError:
            pass
    return True


# ----------------------------------------------------------------------------- files

def fs_ls(path):
    path = os.path.expanduser(path or "~")
    items = []
    for name in os.listdir(path):
        p = os.path.join(path, name)
        try:
            st = os.lstat(p)
            isdir = stat.S_ISDIR(st.st_mode)
            if stat.S_ISLNK(st.st_mode):
                try:
                    isdir = os.path.isdir(p)
                except OSError:
                    pass
            items.append({"name": name, "dir": isdir, "size": st.st_size, "mtime": st.st_mtime})
        except OSError:
            continue
    items.sort(key=lambda i: (not i["dir"], i["name"].lower()))
    return {"path": os.path.abspath(path), "items": items}


def fs_read(path, max_bytes=8 * 1024 * 1024):
    path = os.path.expanduser(path)
    st = os.stat(path)
    if st.st_size > max_bytes:
        raise RuntimeError("file too large (%d bytes)" % st.st_size)
    with open(path, "rb") as f:
        data = f.read()
    try:
        return {"path": path, "text": data.decode("utf-8"), "mtime": st.st_mtime}
    except UnicodeDecodeError:
        return {"path": path, "binary": True, "size": st.st_size, "mtime": st.st_mtime}


def fs_stat(path):
    path = os.path.abspath(os.path.expanduser(path))
    try:
        st = os.stat(path)
    except OSError:
        return {"path": path, "exists": False}
    return {"path": path, "exists": True, "dir": stat.S_ISDIR(st.st_mode), "size": st.st_size, "mtime": st.st_mtime}


def fs_read_b64(path, max_bytes=60 * 1024 * 1024):
    """Raw bytes for the viewer (images, PDFs, HTML...)."""
    path = os.path.expanduser(path)
    st = os.stat(path)
    if st.st_size > max_bytes:
        raise RuntimeError("file too large to preview (%d MB)" % (st.st_size // (1024 * 1024)))
    with open(path, "rb") as f:
        return {"path": path, "size": st.st_size, "mtime": st.st_mtime, "b64": base64.b64encode(f.read()).decode()}


def fs_write(path, text=None, b64=None, expect_mtime=None):
    path = os.path.realpath(os.path.expanduser(path))  # write through symlinks
    if expect_mtime is not None and os.path.exists(path):
        cur = os.stat(path).st_mtime
        if abs(cur - float(expect_mtime)) > 0.0005:
            return {"conflict": True, "mtime": cur}
    data = base64.b64decode(b64) if b64 is not None else (text or "").encode("utf-8")
    mode = None
    if os.path.exists(path):
        mode = stat.S_IMODE(os.stat(path).st_mode)
    tmp = path + ".ccdeck-tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    if mode is not None:
        os.chmod(tmp, mode)
    os.replace(tmp, path)
    return {"path": path, "mtime": os.stat(path).st_mtime}


def upload(name, b64):
    ensure_dirs()
    safe = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in (name or "file"))[-80:]
    path = os.path.join(UPLOADS, time.strftime("%Y%m%d-%H%M%S-") + new_id() + "-" + safe)
    with open(path, "wb") as f:
        f.write(base64.b64decode(b64))
    # prune uploads older than 14 days
    cutoff = time.time() - 14 * 86400
    for fn in os.listdir(UPLOADS):
        p = os.path.join(UPLOADS, fn)
        try:
            if os.stat(p).st_mtime < cutoff:
                os.unlink(p)
        except OSError:
            pass
    return {"path": path}


def rpc_dispatch(req, mux):
    op = req.get("op")
    a = req.get("args") or {}
    if op == "hello":
        return {"proto": PROTO, "version": VERSION, "home": os.path.expanduser("~"),
                "host": socket.gethostname(), "platform": sys.platform}
    if op == "list":
        return list_sessions()
    if op == "new":
        return create_session(a.get("name"), a.get("cwd"), a.get("cmd"),
                              int(a.get("cols") or 120), int(a.get("rows") or 36))
    if op == "revive":
        return revive_session(a["id"])
    if op == "remove":
        return remove_session(a["id"])
    if op == "reorder":
        write_order(a["ids"])
        return True
    if op == "rename":
        m = read_meta(a["id"])
        if not m:
            raise RuntimeError("no such session")
        m["name"] = a["name"]
        write_meta(a["id"], m)  # holder rewrites meta only on state change; fine
        return True
    if op == "attach":
        return mux.attach(a["id"], int(a["ch"]))
    if op == "detach":
        mux.detach(int(a["ch"]))
        return True
    if op == "ls":
        return fs_ls(a.get("path"))
    if op == "read":
        return fs_read(a["path"])
    if op == "stat":
        return fs_stat(a["path"])
    if op == "readb64":
        return fs_read_b64(a["path"])
    if op == "write":
        return fs_write(a["path"], a.get("text"), a.get("b64"), a.get("expect_mtime"))
    if op == "mkdir":
        os.makedirs(os.path.expanduser(a["path"]), exist_ok=True)
        return True
    if op == "move":
        os.rename(os.path.expanduser(a["src"]), os.path.expanduser(a["dst"]))
        return True
    if op == "delete":
        p = os.path.expanduser(a["path"])
        if os.path.isdir(p) and not os.path.islink(p):
            shutil.rmtree(p)
        else:
            os.unlink(p)
        return True
    if op == "upload":
        return upload(a.get("name"), a["b64"])
    raise RuntimeError("unknown op %r" % op)


# ----------------------------------------------------------------------------- mux

class Mux:
    """One per ccdeck server connected to this host. Several servers (say a desktop and a laptop)
    can show the same session, but its pty has one size. The window the user last typed or
    clicked in owns the size; the others are told it (S frames) and draw at that size, scaled.
    Ownership is shared between muxes through ~/.ccdeck/s/<id>.size, so it works with any holder."""

    def __init__(self):
        self.out_lock = threading.Lock()
        self.chans = {}  # ch -> socket
        self.lock = threading.Lock()
        self.stdout = sys.stdout.buffer
        self.stdin = sys.stdin.buffer
        self.sid_of = {}  # ch -> session id
        self.size = {}  # ch -> [cols, rows] its window wants
        self.told = {}  # ch -> last S payload sent
        threading.Thread(target=self.size_watch, daemon=True).start()

    # ---- size ownership
    def me(self, ch):
        return "%d:%d" % (os.getpid(), ch)

    def read_owner(self, sid):
        try:
            with open(os.path.join(SDIR, sid + ".size")) as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def owner_live(self, d):
        if not d or "owner" not in d:
            return False
        pid, _, ch = d["owner"].partition(":")
        if int(pid) == os.getpid():
            return int(ch) in self.chans
        return pid_alive(int(pid))

    def take_size(self, ch, sid, cols, rows):
        d = {"owner": self.me(ch), "cols": cols, "rows": rows}
        path = os.path.join(SDIR, sid + ".size")
        tmp = path + ".%d" % os.getpid()
        try:
            with open(tmp, "w") as f:
                json.dump(d, f)
            os.replace(tmp, path)
        except OSError:
            pass

    def tell(self, ch, d):
        if not d:
            return
        msg = json.dumps({"cols": d.get("cols"), "rows": d.get("rows"), "mine": d.get("owner") == self.me(ch)}).encode()
        if self.told.get(ch) != msg:
            self.told[ch] = msg
            self.send(b"S", ch, msg)

    def size_watch(self):
        while True:
            time.sleep(0.25)
            with self.lock:
                chans = [(ch, self.sid_of.get(ch)) for ch in self.chans]
            cache = {}
            for ch, sid in chans:
                if sid:
                    if sid not in cache:
                        cache[sid] = self.read_owner(sid)
                    self.tell(ch, cache[sid])

    def client_frame(self, t, ch, payload, s):
        """Route a D/R frame from a window to its session, applying size ownership."""
        sid = self.sid_of.get(ch)
        if sid and t == b"R":
            try:
                d = json.loads(payload.decode())
                cols, rows = int(d["cols"]), int(d["rows"])
            except Exception:
                return
            self.size[ch] = [cols, rows]
            cur = self.read_owner(sid)
            mine = (cur or {}).get("owner") == self.me(ch)
            if d.get("attach") and not mine and self.owner_live(cur):
                # (re)attaching doesn't take the size from a window in use elsewhere: the holder
                # repaints at the current size and this window follows it until clicked/typed in
                self.tell(ch, cur)
                payload = json.dumps({"cols": cur["cols"], "rows": cur["rows"], "attach": True}).encode()
            elif d.get("claim") or mine or not self.owner_live(cur):
                self.take_size(ch, sid, cols, rows)
                self.tell(ch, self.read_owner(sid))
                if d.get("claim"):
                    payload = json.dumps({"cols": cols, "rows": rows}).encode()
            else:
                return  # another window owns the size; this one draws at it, scaled
        elif sid and t == b"D" and ch in self.size:
            cur = self.read_owner(sid)
            if (cur or {}).get("owner") != self.me(ch):
                cols, rows = self.size[ch]  # typing here: this window takes the size
                self.take_size(ch, sid, cols, rows)
                s.sendall(pack(b"R", json.dumps({"cols": cols, "rows": rows}).encode()))
                self.tell(ch, self.read_owner(sid))
        s.sendall(pack(t, payload))

    def send(self, t, ch, payload):
        frame = t + struct.pack(">II", ch, len(payload)) + payload
        with self.out_lock:
            self.stdout.write(frame)
            self.stdout.flush()

    def attach(self, sid, ch):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.connect(sock_path(sid))
        except OSError:
            s.close()
            if "@" in sid:
                raise RuntimeError("this is a hidden process: ccdeck lost its connection point, so it can't be shown. "
                                   "Close this tab; right-click it in the sidebar to stop it")
            raise RuntimeError("session %s is not running" % sid)
        with self.lock:
            old = self.chans.pop(ch, None)
            self.chans[ch] = s
            self.sid_of[ch] = sid
            self.told.pop(ch, None)
        if old:
            old.close()
        threading.Thread(target=self.pump, args=(ch, s), daemon=True).start()
        return True

    def detach(self, ch):
        with self.lock:
            s = self.chans.pop(ch, None)
            self.sid_of.pop(ch, None)
            self.size.pop(ch, None)
            self.told.pop(ch, None)
        if s:
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            s.close()

    def pump(self, ch, s):
        try:
            while True:
                t, payload = read_frame(s)
                if t is None:
                    break
                self.send(t, ch, payload)
        except OSError:
            pass
        with self.lock:
            if self.chans.get(ch) is s:
                del self.chans[ch]
        self.send(b"C", ch, b"")

    def rpc(self, rid, payload):
        try:
            req = json.loads(payload.decode())
            res = {"ok": True, "result": rpc_dispatch(req, self)}
        except Exception as e:
            res = {"ok": False, "error": "%s: %s" % (type(e).__name__, e)}
        self.send(b"A", rid, json.dumps(res).encode())

    def run(self):
        ensure_dirs()
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
        # sync marker: lets the client skip anything a noisy shell rc printed first
        with self.out_lock:
            self.stdout.write(MUX_MAGIC)
            self.stdout.flush()
        while True:
            hdr = self.stdin.read(9)
            if not hdr or len(hdr) < 9:
                break
            t = hdr[:1]
            ch, n = struct.unpack(">II", hdr[1:])
            payload = self.stdin.read(n) if n else b""
            if t == b"Q":
                threading.Thread(target=self.rpc, args=(ch, payload), daemon=True).start()
            elif t in (b"D", b"R", b"K"):
                with self.lock:
                    s = self.chans.get(ch)
                if s:
                    try:
                        if t == b"K":
                            s.sendall(pack(t, payload))
                        else:
                            self.client_frame(t, ch, payload, s)
                    except OSError:
                        pass
        os._exit(0)


# ----------------------------------------------------------------------------- cli

def cli_attach(sid):
    import tty
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(sock_path(sid))
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd)
    rows, cols = shutil.get_terminal_size()[::-1]
    s.sendall(pack(b"R", json.dumps({"cols": cols, "rows": rows, "attach": True}).encode()))
    tty.setraw(fd)
    try:
        while True:
            r, _, _ = select.select([s, fd], [], [])
            if fd in r:
                data = os.read(fd, 4096)
                if b"\x1c" in data:  # Ctrl-\ detaches
                    break
                s.sendall(pack(b"D", data))
            if s in r:
                t, payload = read_frame(s)
                if t is None:
                    break
                if t == b"D":
                    os.write(1, payload)
                elif t == b"E":
                    os.write(1, b"\r\n[ccdeck: session exited]\r\n")
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old)
        print("\n[ccdeck: detached]")



# ----------------------------------------------------------------------------- boot revive
# After a reboot every holder is gone. The client revives lost sessions when it connects, but
# that needs a window open; this brings them back at boot on their own.
BOOT_TAG = "# ccdeck-boot-revive"
LAUNCHD_LABEL = "dev.ccdeck.revive"


def boot_script_path():
    """The script path the boot hook should run: the stable ~/.ccdeck/ccdeck.py link on hosts the
    client deploys to (the versioned file underneath changes on every upgrade), else this file."""
    here = os.path.abspath(__file__)
    link = os.path.join(BASE, "ccdeck.py")
    if os.path.dirname(here) == os.path.join(BASE, "bin") and os.path.exists(link):
        return link
    return here


def revive_all():
    ensure_dirs()
    # cron / launchd give a bare environment: the holder runs $SHELL -l -i, so make that the
    # user's real login shell (it sets PATH the usual way)
    try:
        pw = pwd.getpwuid(os.getuid())
        os.environ["SHELL"] = pw.pw_shell or "/bin/sh"
        os.environ.setdefault("HOME", pw.pw_dir)
        os.environ.setdefault("USER", pw.pw_name)
        os.environ.setdefault("LOGNAME", pw.pw_name)
    except KeyError:
        pass
    default_locale(os.environ)
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    for m in list_sessions():
        if m.get("state") != "lost":
            continue  # alive or hidden
        ex, term = m.get("exited_at"), m.get("term_at")
        if ex and not (term and term - ex < 120):
            continue  # its program had ended on its own before the shutdown
        try:
            revive_session(m["id"])
            print("%s revived %s (%s) in %s" % (stamp, m["id"], m.get("name"), m.get("cwd")), flush=True)
        except Exception as e:
            print("%s could not revive %s (%s): %s" % (stamp, m["id"], m.get("name"), e), flush=True)


def _crontab():
    if not shutil.which("crontab"):
        return None
    r = subprocess.run(["crontab", "-l"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True)
    return r.stdout if r.returncode == 0 else ""


def boot_hook(action="install"):
    """Idempotent. Linux: a tagged @reboot line in the user's crontab (other lines untouched).
    macOS: a LaunchAgent that runs at login (Claude's credentials live in the login keychain,
    which is locked until then)."""
    ensure_dirs()
    log = os.path.join(BASE, "boot.log")
    # /usr/bin/python3 outlives Homebrew/pyenv upgrades that would strand a versioned sys.executable
    py = "/usr/bin/python3" if os.access("/usr/bin/python3", os.X_OK) else sys.executable
    run = [py, boot_script_path(), "revive-all"]
    if sys.platform == "darwin":
        plist = os.path.expanduser("~/Library/LaunchAgents/%s.plist" % LAUNCHD_LABEL)
        if action == "status":
            return "installed" if os.path.exists(plist) else "not installed"
        if action == "remove":
            if os.path.exists(plist):
                os.unlink(plist)
            return "removed"
        args = "".join("<string>%s</string>" % a.replace("&", "&amp;").replace("<", "&lt;") for a in run)
        body = ('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
                '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>'
                '<key>Label</key><string>%s</string><key>ProgramArguments</key><array>%s</array>'
                '<key>RunAtLoad</key><true/><key>StandardOutPath</key><string>%s</string>'
                '<key>StandardErrorPath</key><string>%s</string></dict></plist>\n') % (LAUNCHD_LABEL, args, log, log)
        try:
            with open(plist) as f:
                if f.read() == body:
                    return "installed"
        except OSError:
            pass
        os.makedirs(os.path.dirname(plist), exist_ok=True)
        with open(plist, "w") as f:
            f.write(body)
        return "installed"  # launchd reads it at the next login; nothing to load now
    tab = _crontab()
    if tab is None:
        return "no crontab on this host"
    keep = [l for l in tab.splitlines() if BOOT_TAG not in l]
    if action == "status":
        return "installed" if len(keep) != len(tab.splitlines()) else "not installed"
    line = "@reboot sleep 15; %s >>%s 2>&1 %s" % (" ".join(shlex.quote(a) for a in run), shlex.quote(log), BOOT_TAG)
    new = keep + ([line] if action == "install" else [])
    if new == tab.splitlines():
        return "installed" if action == "install" else "removed"
    r = subprocess.run(["crontab", "-"], input="\n".join(new) + "\n", universal_newlines=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if r.returncode:
        return "crontab failed: " + r.stderr.strip()
    return "installed" if action == "install" else "removed"


def ensure_boot_hook():
    if os.path.exists(os.path.join(BASE, "no-boot-revive")):
        return
    try:
        boot_hook("install")
    except Exception:
        pass


def main():
    args = sys.argv[1:]
    cmd = args[0] if args else "ls"
    if cmd == "mux":
        threading.Thread(target=ensure_boot_hook, daemon=True).start()
        Mux().run()
    elif cmd == "holder-bg":
        if os.fork() == 0:
            ensure_dirs()
            Holder(args[1]).run()
        os._exit(0)
    elif cmd == "holder":
        ensure_dirs()
        Holder(args[1]).run()
    elif cmd == "ls":
        ensure_dirs()
        for m in list_sessions():
            print("%-8s %-8s %-24s %s" % (m["id"], m.get("state"), m.get("name"), m.get("cwd")))
    elif cmd == "new":
        print(json.dumps(create_session(cwd=args[1] if len(args) > 1 else None,
                                        cmd=args[2] if len(args) > 2 else None)))
    elif cmd == "attach":
        cli_attach(args[1])
    elif cmd == "rm":
        for sid in args[1:]:
            remove_session(sid)
    elif cmd == "revive-all":
        revive_all()
    elif cmd == "boot-hook":
        print(boot_hook(args[1] if len(args) > 1 else "install"))
    elif cmd == "version":
        print(VERSION, PROTO)
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
