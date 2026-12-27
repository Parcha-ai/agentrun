# A process the peer-check tests drive one line at a time on stdin: it connects to the proxy, asks it, hides its open files,
# forks, hands its socket to another process, and so on, each the way a process of the same user could. Each command
# answers one line on stdout. Linux only (prctl, SCM_RIGHTS).
import ctypes
import os
import signal
import socket
import sys
import time

PR_SET_PDEATHSIG = 1
PR_SET_DUMPABLE = 4
libc = ctypes.CDLL(None, use_errno=True)
sock = None
kept = []
FIRST_THREAD_ENDS = "import ctypes, threading, time; threading.Thread(target=time.sleep, args=(120,)).start(); ctypes.CDLL(None).pthread_exit(None)"


def say(line):
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def ask(key):
    """The answer's status, and when (epoch ms) its head, its body's first byte and its end came. A chunked body is read
    to its last chunk, so the next request on the connection reads only its own answer."""
    body = b"{}"
    sock.sendall(
        b"POST /v1/test HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\nauthorization: Bearer "
        + key.encode()
        + b"\r\ncontent-length: "
        + str(len(body)).encode()
        + b"\r\n\r\n"
        + body
    )
    now = lambda: int(time.time() * 1000)
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = sock.recv(65536)
        if not chunk:
            break
        data += chunk
    head_at = now()
    head, _, rest = data.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    length = 0
    chunked = False
    for line in lines[1:]:
        name, _, value = line.partition(":")
        if name.strip().lower() == "content-length":
            length = int(value.strip())
        if name.strip().lower() == "transfer-encoding" and "chunked" in value.lower():
            chunked = True
    first_at = head_at if rest else None
    done = (lambda: rest.endswith(b"0\r\n\r\n")) if chunked else (lambda: len(rest) >= length)
    while not done():
        chunk = sock.recv(65536)
        if not chunk:
            break
        if first_at is None:
            first_at = now()
        rest += chunk
    status = lines[0].split(" ")[1] if lines and len(lines[0].split(" ")) > 1 else "none"
    return status, head_at, first_at if first_at is not None else head_at, now()


for raw in sys.stdin:
    words = raw.split()
    if not words:
        continue
    cmd, args = words[0], words[1:]
    try:
        if cmd == "connect":
            # connect <proxy port> [<local address> <local port>]
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if len(args) >= 3:
                sock.bind((args[1], int(args[2])))
            sock.connect(("127.0.0.1", int(args[0])))
            say("PORT %d" % sock.getsockname()[1])
        elif cmd == "request":
            say("STATUS " + ask(args[0])[0])
        elif cmd == "timed":
            # timed <key>: the status, then when (epoch ms) the head, the body's first byte and its end came.
            say("TIMED %s %d %d %d" % ask(args[0]))
        elif cmd == "nodump":
            if libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
                raise OSError(ctypes.get_errno(), "prctl")
            say("OK")
        elif cmd == "fork":
            # A child that keeps the socket (inherited) and sleeps until this process ends.
            pid = os.fork()
            if pid == 0:
                libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
                sys.stdin.close()
                while True:
                    signal.pause()
            say("CHILD %d" % pid)
        elif cmd == "spawn":
            # spawn <ms>: a child started the way a CLI starts a tool: forked holding a copy of every descriptor (the
            # socket's too, close-on-exec), then, <ms> later, exec'd into a program that keeps running, which closes it.
            pid = os.fork()
            if pid == 0:
                libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
                time.sleep(int(args[0]) / 1000)
                os.execv("/bin/sleep", ["sleep", "120"])
            say("CHILD %d" % pid)
        elif cmd == "exec-keep":
            # exec-keep keep: a child that execs at once into a program that keeps the socket (made inheritable, as fd 9)
            # until it is killed: another program's code with the pin's connection. One process that forks nothing, so
            # the holders are exactly the pin and this child, and a kill of the child ends it. (A shell here would fork
            # and its fork would hold fd 9 for a moment: a third holder a walk can read.)
            if args != ["keep"]:
                raise ValueError("exec-keep takes keep")
            pid = os.fork()
            if pid == 0:
                libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
                os.dup2(sock.fileno(), 9)
                os.execv("/bin/sleep", ["sleep", "120"])
            say("CHILD %d" % pid)
        elif cmd == "exec-keep-cloexec":
            # exec-keep-cloexec <ms|keep>: as exec-keep, but the program it execs marks the kept socket close-on-exec again
            # at once, as a child's copy is marked in the middle of its exec: another program's code, not a child mid-exec.
            pid = os.fork()
            if pid == 0:
                libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
                os.dup2(sock.fileno(), 9)
                code = "import os, time; os.set_inheritable(9, False); time.sleep(%f); os.close(9); time.sleep(120)"
                os.execv(sys.executable, ["python3", "-c", code % (120 if args[0] == "keep" else int(args[0]) / 1000)])
            say("CHILD %d" % pid)
        elif cmd == "exec-keep-threaded":
            # exec-keep-threaded: as exec-keep, but the first thread of the program it execs ends, and a second one lives on
            # with its open files. Linux shows such a process as a zombie.
            pid = os.fork()
            if pid == 0:
                libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
                os.dup2(sock.fileno(), 9)
                os.execv(sys.executable, ["python3", "-c", FIRST_THREAD_ENDS])
            say("CHILD %d" % pid)
        elif cmd == "give":
            # give <unix path>: hand this socket to whoever connects there, and keep it too.
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            server.bind(args[0])
            server.listen(1)
            say("LISTENING")
            conn, _ = server.accept()
            socket.send_fds(conn, [b"x"], [sock.fileno()])
            kept.extend([server, conn])
            say("GAVE")
        elif cmd == "take":
            # take <unix path>: the socket another process hands over, used from here on.
            conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            conn.connect(args[0])
            _, fds, _, _ = socket.recv_fds(conn, 1, 1)
            kept.append(conn)
            sock = socket.socket(fileno=fds[0])
            say("TOOK")
        elif cmd == "stash":
            # The socket put in flight on a unix pair and closed here: no process holds it until it is taken back.
            a, b = socket.socketpair()
            socket.send_fds(a, [b"x"], [sock.fileno()])
            os.close(sock.detach())
            kept.extend([a, b])
            say("STASHED")
        elif cmd == "unstash":
            _, fds, _, _ = socket.recv_fds(kept[-1], 1, 1)
            del kept[-2:]
            sock = socket.socket(fileno=fds[0])
            say("UNSTASHED")
        elif cmd == "rst":
            # Closed with a reset: no TIME_WAIT, so its ends are free at once.
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\x01\x00\x00\x00\x00\x00\x00\x00")
            sock.close()
            say("OK")
        elif cmd == "pid":
            say("PID %d" % os.getpid())
        elif cmd == "exit":
            say("BYE")
            break
        else:
            say("ERROR unknown " + cmd)
    except Exception as error:  # noqa: BLE001 - every failure is the test's to read
        say("ERROR %s" % error)
