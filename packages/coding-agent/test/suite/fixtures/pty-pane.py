#!/usr/bin/env python3
"""A terminal pane for tests: runs argv[1:] on a new pty.

stdin: JSON lines {"write": str} | {"resize": [cols, rows]} | {"kill": true}.
stdout: raw pty output. Exit code: the child's (128 + signal when killed).
Initial size from PANE_COLS / PANE_ROWS (default 80x24).
"""
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


try:
    master, slave = pty.openpty()
except Exception as exc:
    sys.stdout.write(f"pty-pane setup failed in openpty: {exc!r}" + chr(10))
    sys.stdout.flush()
    sys.stderr.write(f"pty-pane setup failed in openpty: {exc!r}" + chr(10))
    sys.stderr.flush()
    sys.exit(70)
set_size(master, int(os.environ.get("PANE_COLS", "80")), int(os.environ.get("PANE_ROWS", "24")))
pid = os.fork()
if pid == 0:
    os.close(master)
    # os.login_tty needs Python 3.11; the CI image ships 3.10. Its three steps, spelled out.
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for fd in (0, 1, 2):
        os.dup2(slave, fd)
    if slave > 2:
        os.close(slave)
    os.execvp(sys.argv[1], sys.argv[1:])
os.close(slave)

pending = b""
stdin_open = True
while True:
    ready, _, _ = select.select([master, 0] if stdin_open else [master], [], [])
    if master in ready:
        try:
            data = os.read(master, 65536)
        except OSError:
            data = b""
        if not data:
            break
        os.write(1, data)
    if stdin_open and 0 in ready:
        chunk = os.read(0, 65536)
        if not chunk:
            stdin_open = False
            os.kill(pid, signal.SIGHUP)
            continue
        pending += chunk
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            command = json.loads(line)
            if "write" in command:
                os.write(master, command["write"].encode())
            if "resize" in command:
                set_size(master, *command["resize"])
            if command.get("kill"):
                os.kill(pid, signal.SIGKILL)

_, status = os.waitpid(pid, 0)
code = os.waitstatus_to_exitcode(status)
sys.exit(128 - code if code < 0 else code)
