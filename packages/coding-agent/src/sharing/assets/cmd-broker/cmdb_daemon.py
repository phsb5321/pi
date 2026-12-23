"""cmd-broker daemon (sections 3, 5 and 6 of the contract).

One thread, one loop over a selector.  The loop watches the listening socket,
the connections, and for every child its two pipes and a pidfd.

The daemon sends no signal, ends no child and closes a child's pipe only
after the pipe has reached its end.  Whenever the daemon is in doubt it
answers "private" and the client runs the command by itself.

Broker is the part without sockets: requests go in as (connection, kind,
body), answers go out through connection.reply().  Server adds the socket.
"""
import collections
import json
import os
import selectors
import subprocess
import sys
import time

import cmdb_rules as R
import cmdb_tree as T

READ = selectors.EVENT_READ
WRITE = selectors.EVENT_WRITE
MAX_REQUEST = 64 << 20
DRAIN_SECONDS = 10.0
POLL_SECONDS = 0.02


def exit_status(returncode):
    """The exit status a caller sees: a child ended by signal N gives 128 + N."""
    return 128 - returncode if returncode < 0 else returncode


class Run:
    __slots__ = ('id', 'key', 'dkey', 'cwd', 'ignore', 'tree', 'proc', 'pidfd', 'out_fd',
                 'err_fd', 'out', 'err', 'rc', 'done', 'started', 'waiters')


class Broker:
    def __init__(self, max_age=300.0, max_results=256, max_bytes=67108864,
                 max_result_bytes=8388608, join_max_age=900.0, max_tree_entries=50000,
                 idle_exit=0.0):
        self.max_age = max_age
        self.max_results = max_results
        self.max_bytes = max_bytes
        self.max_result_bytes = max_result_bytes
        self.join_max_age = join_max_age
        self.max_tree_entries = max_tree_entries
        self.idle_exit = idle_exit
        self.sel = selectors.DefaultSelector()
        self.count = dict(requests=0, runs_started=0, joins=0, cache_hits=0, results_stored=0,
                          demoted=0, private_answers=0, runs_ended=0, waiters_gone=0)
        self.store = collections.OrderedDict()   # identity -> (run id, status, out, err, ended, size)
        self.stored_bytes = 0
        self.inflight = {}                       # identity -> the newest run of it
        self.runs = set()                        # every run that has not ended
        self.poll_runs = []                      # runs without a pidfd
        self.demoted = set()                     # (argv, folder)
        self.strikes = {}                        # (argv, folder) -> tree changes in a row
        self.cache = {}                          # content hashes, see cmdb_tree
        self.batch = []                          # whole requests read in this turn
        self.ended = []                          # runs that ended in this turn
        self.waiters = 0
        self.stopping = False
        self.seq = 0
        self.last_activity = time.monotonic()

    # ------------------------------------------------------------- requests

    def submit(self, conn, kind, body):
        self.batch.append((conn, kind, body))

    def private(self, conn, why):
        self.count['private_answers'] += 1
        conn.reply((b'P ' + why.replace('\n', ' ').encode('utf-8', 'backslashreplace') + b'\n',))

    def tree(self, cwd, ignore, memo):
        """(hash, None) or (None, why).  `memo` lives for one turn of the loop:
        every request of the turn was read before the first hash of the turn
        was taken, so none of them gets a tree older than its arrival."""
        k = (cwd, ignore)
        v = memo.get(k)
        if v is None:
            try:
                v = (T.tree_hash(cwd, ignore, self.max_tree_entries, self.cache), None)
            except T.TreeError as e:
                v = (None, str(e))
            except (OSError, ValueError) as e:
                v = (None, str(e))
            memo[k] = v
        return v

    def dispatch(self, conn, kind, body, memo):
        try:
            if kind == b'run':
                self.request_run(conn, body, memo)
            elif kind == b'status':
                text = json.dumps(self.status(), sort_keys=True).encode('ascii')
                conn.reply((b'S %d\n' % len(text), text))
            elif kind == b'stop':
                self.stopping = True
                conn.reply((b'K\n',))
            else:
                conn.reply(())
        except Exception as e:                   # never fall over a request
            try:
                self.private(conn, 'the daemon failed on this request: %s' % type(e).__name__)
            except Exception:
                pass

    def request_run(self, conn, body, memo):
        self.count['requests'] += 1
        self.last_activity = time.monotonic()
        try:
            argv, cwd, env, umask = R.parse_run(body)
        except (ValueError, IndexError):
            return self.private(conn, 'the request cannot be read')
        if self.stopping:
            return self.private(conn, 'the daemon is finishing')
        if not cwd.startswith('/'):
            return self.private(conn, 'the working directory is no absolute path')
        try:
            cwd = os.path.realpath(cwd)
        except (OSError, ValueError):
            return self.private(conn, 'the working directory cannot be resolved')
        rule, why, exe, cfg = R.classify(argv, cwd, env)
        if rule is None:
            return self.private(conn, why)
        targv = tuple(argv)
        dkey = (targv, cwd)
        if dkey in self.demoted:
            return self.private(conn, 'demoted: this command changed its tree twice in a row')
        ignore = cfg[2]
        tree, why = self.tree(cwd, ignore, memo)
        if tree is None:
            return self.private(conn, 'the tree cannot be shared: ' + why)
        try:
            real = os.path.realpath(exe)
            st = os.stat(real)
        except (OSError, ValueError):
            return self.private(conn, 'the executable cannot be read')
        tool = (real, st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)
        key = (targv, cwd, tuple(sorted(env.items())), umask, tree, tool)
        now = time.monotonic()
        hit = self.store.get(key)
        if hit is not None:
            if now - hit[4] <= self.max_age:
                self.store.move_to_end(key)
                self.count['cache_hits'] += 1
                head = b'R cached %s %d %d %d\n' % (hit[0], hit[1], len(hit[2]), len(hit[3]))
                return conn.reply((head, hit[2], hit[3]))
            self.drop(key)
        run = self.inflight.get(key)
        if run is not None and now - run.started < self.join_max_age:
            self.count['joins'] += 1
        else:
            run = self.start(key, dkey, argv, cwd, env, umask, exe, tree, ignore)
            if run is None:
                return self.private(conn, 'the command could not be started')
        run.waiters.append(conn)
        conn.run = run
        self.waiters += 1

    def start(self, key, dkey, argv, cwd, env, umask, exe, tree, ignore):
        try:
            proc = subprocess.Popen(argv, executable=exe, cwd=cwd, env=env, umask=umask,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, bufsize=0, close_fds=True)
        except (OSError, ValueError, subprocess.SubprocessError):
            return None
        self.seq += 1
        run = Run()
        run.id = b'r%d-%d' % (os.getpid(), self.seq)
        run.key = key
        run.dkey = dkey
        run.cwd = cwd
        run.ignore = ignore
        run.tree = tree
        run.proc = proc
        run.out = []
        run.err = []
        run.rc = None
        run.done = False
        run.started = time.monotonic()
        run.waiters = []
        run.out_fd = proc.stdout.fileno()
        run.err_fd = proc.stderr.fileno()
        os.set_blocking(run.out_fd, False)
        os.set_blocking(run.err_fd, False)
        self.sel.register(run.out_fd, READ, ('out', run))
        self.sel.register(run.err_fd, READ, ('err', run))
        try:
            run.pidfd = os.pidfd_open(proc.pid)
            self.sel.register(run.pidfd, READ, ('pid', run))
        except (OSError, AttributeError):
            run.pidfd = -1
            self.poll_runs.append(run)
        self.inflight[key] = run
        self.runs.add(run)
        self.count['runs_started'] += 1
        return run

    def forget(self, conn):
        """A waiter went away.  Its run goes on."""
        run = conn.run
        if run is not None:
            conn.run = None
            try:
                run.waiters.remove(conn)
            except ValueError:
                pass
            else:
                self.waiters -= 1
                self.count['waiters_gone'] += 1

    # ------------------------------------------------------------- children

    def on_pipe(self, which, run):
        fd = run.out_fd if which == 'out' else run.err_fd
        sink = run.out if which == 'out' else run.err
        for _ in range(16):
            try:
                data = os.read(fd, 1 << 18)
            except (BlockingIOError, InterruptedError):
                return
            except OSError:
                data = b''
            if data:
                sink.append(data)
                continue
            self.sel.unregister(fd)             # the end of the pipe: every writer has closed it
            if which == 'out':
                run.proc.stdout.close()
                run.out_fd = -1
            else:
                run.proc.stderr.close()
                run.err_fd = -1
            self.check_end(run)
            return

    def on_pid(self, run):
        rc = run.proc.poll()
        if rc is None:
            return
        if run.pidfd >= 0:
            self.sel.unregister(run.pidfd)
            os.close(run.pidfd)
            run.pidfd = -1
        run.rc = rc
        self.check_end(run)

    def check_end(self, run):
        if run.rc is not None and run.out_fd < 0 and run.err_fd < 0 and not run.done:
            run.done = True
            self.ended.append(run)

    def finish(self, run, memo):
        self.runs.discard(run)
        if self.inflight.get(run.key) is run:
            del self.inflight[run.key]
        self.count['runs_ended'] += 1
        self.last_activity = time.monotonic()
        out = b''.join(run.out)
        err = b''.join(run.err)
        run.out = run.err = None
        run.proc = None
        signaled = run.rc < 0
        status = exit_status(run.rc)
        after, _ = self.tree(run.cwd, run.ignore, memo)
        changed = after != run.tree
        dkey = run.dkey
        if changed:
            n = self.strikes.get(dkey, 0) + 1
            if n >= 2:
                self.strikes.pop(dkey, None)
                if dkey not in self.demoted:
                    self.demoted.add(dkey)
                    self.count['demoted'] += 1
            else:
                self.strikes[dkey] = n
        else:
            self.strikes.pop(dkey, None)
        size = len(out) + len(err)
        if (not signaled and not changed and self.max_age > 0 and self.max_results > 0
                and size <= self.max_result_bytes and size <= self.max_bytes):
            self.put(run.key, (run.id, status, out, err, time.monotonic(), size))
        head = b'R shared %s %d %d %d\n' % (run.id, status, len(out), len(err))
        chunks = (head, out, err)
        waiters = run.waiters
        run.waiters = []
        for conn in waiters:
            conn.run = None
            self.waiters -= 1
            conn.reply(chunks)

    # ---------------------------------------------------------------- store

    def put(self, key, result):
        self.drop(key)
        self.store[key] = result
        self.stored_bytes += result[5]
        self.count['results_stored'] += 1
        while self.store and (len(self.store) > self.max_results or self.stored_bytes > self.max_bytes):
            _, old = self.store.popitem(last=False)     # the least recently used goes first
            self.stored_bytes -= old[5]

    def drop(self, key):
        old = self.store.pop(key, None)
        if old is not None:
            self.stored_bytes -= old[5]

    def sweep(self):
        now = time.monotonic()
        for key in [k for k, v in self.store.items() if now - v[4] > self.max_age]:
            self.drop(key)

    def status(self):
        self.sweep()
        d = dict(self.count)
        d.update(in_flight=len(self.runs), waiters=self.waiters, stored_results=len(self.store),
                 stored_bytes=self.stored_bytes, pid=os.getpid(), stopping=int(self.stopping),
                 cached_files=len(self.cache))
        return d

    # ----------------------------------------------------------------- loop

    def on_event(self, kind, obj, mask):
        if kind == 'out' or kind == 'err':
            self.on_pipe(kind, obj)
        elif kind == 'pid':
            self.on_pid(obj)

    def turn(self, timeout=None):
        """One turn: wait for events, read, then end runs and answer requests."""
        if self.poll_runs and (timeout is None or timeout > POLL_SECONDS):
            timeout = POLL_SECONDS
        if self.batch or self.ended:
            timeout = 0
        for key, mask in self.sel.select(timeout):
            kind, obj = key.data
            self.on_event(kind, obj, mask)
        if self.poll_runs:
            for run in list(self.poll_runs):
                self.on_pid(run)
                if run.rc is not None:
                    self.poll_runs.remove(run)
        if self.ended or self.batch:
            memo = {}
            ended, self.ended = self.ended, []
            for run in ended:
                self.finish(run, memo)
            batch, self.batch = self.batch, []
            for conn, kind, body in batch:
                if conn.state != 'closed':
                    self.dispatch(conn, kind, body, memo)

    def idle_left(self, now):
        """Seconds until the idle exit, or None when there is none to wait for."""
        if self.idle_exit <= 0 or self.stopping or self.runs:
            return None
        return max(0.0, self.last_activity + self.idle_exit - now)


class Conn:
    """A connection of a client."""
    __slots__ = ('server', 'sock', 'buf', 'need', 'kind', 'state', 'run', 'out', 'off', 'writing')

    def __init__(self, server, sock):
        self.server = server
        self.sock = sock
        self.buf = bytearray()
        self.need = -1
        self.kind = b''
        self.state = 'read'             # read -> wait -> write -> closed
        self.run = None
        self.out = None
        self.off = 0
        self.writing = False

    def reply(self, chunks):
        if self.state == 'closed':
            return
        self.state = 'write'
        self.out = collections.deque(c for c in chunks if c)
        self.off = 0
        self.server.flush(self)


class Server(Broker):
    """Broker plus the socket."""

    def __init__(self, **options):
        Broker.__init__(self, **options)
        self.lsock = None
        self.path = None
        self.ident = None
        self.conns = set()
        self.uid = os.getuid()
        self.accept_after = 0.0
        self.listening = False

    # --------------------------------------------------------------- socket

    def listen(self, path):
        """Bind and listen.  Returns False when another daemon answers."""
        import fcntl
        import socket
        path = os.path.abspath(path)
        folder, name = os.path.split(path)
        if not os.path.isdir(folder):
            os.makedirs(folder, mode=0o700, exist_ok=True)
            os.chmod(folder, 0o700)
        dfd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            try:
                fcntl.flock(dfd, fcntl.LOCK_EX) # two daemons that start together take turns here
            except OSError:
                pass                            # a file system without locks: start without one
            if _answers(path):
                return False
            try:
                st = os.lstat(path)
            except FileNotFoundError:
                st = None
            if st is not None:
                kind = st.st_mode & 0o170000
                if kind == 0o140000 or (kind == 0o100000 and st.st_size == 0):
                    os.unlink(path)             # a socket file that nobody answers
                else:
                    raise OSError(17, '%s is there and is no socket' % path)
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                old = os.umask(0o177)
                try:
                    _bind(s, dfd, folder, name)
                finally:
                    os.umask(old)
                os.chmod(name, 0o600, dir_fd=dfd)
                s.listen(1024)
                s.setblocking(False)
                st = os.stat(name, dir_fd=dfd)
            except BaseException:
                s.close()
                raise
        finally:
            os.close(dfd)                       # this also gives the lock back
        self.lsock = s
        self.path = path
        self.ident = (st.st_dev, st.st_ino)
        self.sel.register(s, READ, ('listen', None))
        self.listening = True
        return True

    def unlisten(self):
        if self.lsock is None:
            return
        if self.listening:
            try:
                self.sel.unregister(self.lsock)
            except (KeyError, ValueError):
                pass
            self.listening = False
        try:
            st = os.lstat(self.path)
            if (st.st_dev, st.st_ino) == self.ident:
                os.unlink(self.path)
        except OSError:
            pass
        try:
            self.lsock.close()
        except OSError:
            pass
        self.lsock = None

    def on_accept(self):
        import socket
        import struct
        for _ in range(64):
            try:
                s, _addr = self.lsock.accept()
            except (BlockingIOError, InterruptedError):
                return
            except OSError:
                # no free descriptor: leave the callers in the queue for a moment
                self.sel.unregister(self.lsock)
                self.listening = False
                self.accept_after = time.monotonic() + 0.05
                return
            try:
                cred = s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i'))
                uid = struct.unpack('3i', cred)[1]
            except (OSError, struct.error):
                uid = -1
            if uid != self.uid:                 # only peers with the daemon's own user id
                s.close()
                continue
            s.setblocking(False)
            conn = Conn(self, s)
            self.conns.add(conn)
            self.sel.register(s, READ, ('conn', conn))

    def on_conn(self, conn, mask):
        if conn.state == 'write':
            return self.flush(conn)
        try:
            data = conn.sock.recv(65536)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            data = b''
        if not data:
            return self.close(conn)             # a waiter went away, or half a request
        if conn.state != 'read':
            return                              # a waiter has nothing more to say
        conn.buf += data
        if conn.need < 0:
            i = conn.buf.find(b'\n')
            if i < 0:
                if len(conn.buf) > 256:
                    self.close(conn)
                return
            head = bytes(conn.buf[:i]).split(b' ')
            if len(head) != 3 or head[0] != R.PROTO or not head[2].isdigit():
                return self.close(conn)
            conn.kind = head[1]
            conn.need = int(head[2])
            del conn.buf[:i + 1]
            if conn.need > MAX_REQUEST:
                return self.close(conn)
        if len(conn.buf) >= conn.need:
            body = bytes(conn.buf[:conn.need])
            conn.buf = None
            conn.state = 'wait'
            self.submit(conn, conn.kind, body)

    def flush(self, conn):
        s = conn.sock
        out = conn.out
        try:
            while out:
                chunk = out[0]
                n = s.send(memoryview(chunk)[conn.off:] if conn.off else chunk)
                conn.off += n
                if conn.off >= len(chunk):
                    out.popleft()
                    conn.off = 0
        except (BlockingIOError, InterruptedError):
            if not conn.writing:
                conn.writing = True
                self.sel.modify(s, WRITE, ('conn', conn))
            return
        except OSError:
            pass                                # the peer went away
        self.close(conn)

    def close(self, conn):
        if conn.state == 'closed':
            return
        self.forget(conn)
        conn.state = 'closed'
        conn.out = None
        try:
            self.sel.unregister(conn.sock)
        except (KeyError, ValueError):
            pass
        try:
            conn.sock.close()
        except OSError:
            pass
        self.conns.discard(conn)

    def on_event(self, kind, obj, mask):
        if kind == 'conn':
            self.on_conn(obj, mask)
        elif kind == 'listen':
            self.on_accept()
        else:
            Broker.on_event(self, kind, obj, mask)

    # ----------------------------------------------------------------- loop

    def serve(self):
        drain_until = None
        while True:
            now = time.monotonic()
            if not self.listening and self.lsock is not None and now >= self.accept_after:
                self.sel.register(self.lsock, READ, ('listen', None))
                self.listening = True
            left = self.idle_left(now)
            if left is not None and left <= 0:
                self.stopping = True            # idle: finish as after `stop`
            if self.stopping and not self.runs and not self.batch and not self.ended:
                writing = False
                for conn in self.conns:
                    if conn.state == 'write':
                        writing = True
                        break
                if not writing:
                    break
                if drain_until is None:
                    drain_until = now + DRAIN_SECONDS
                elif now >= drain_until:
                    break
            timeout = None
            if left is not None and left > 0:
                timeout = left + 0.005
            if self.stopping:
                timeout = 0.5 if timeout is None else min(timeout, 0.5)
            if not self.listening and self.lsock is not None:
                timeout = 0.05 if timeout is None else min(timeout, 0.05)
            self.turn(timeout)
        self.unlisten()
        for conn in list(self.conns):
            self.close(conn)
        return 0


def _answers(path):
    """True when something accepts connections on the socket file."""
    import socket
    import cmdb_client
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        if len(os.fsencode(path)) <= 100:
            s.connect(path)
        else:
            cmdb_client._connect_long(s, path)      # the same way the client takes
        return True
    except OSError:
        return False
    finally:
        s.close()


def _bind(s, dfd, folder, name):
    """Bind `s` to folder/name.  A socket address holds 108 bytes, so a long
    path is bound through the folder's descriptor, and a long name under a
    short one that is then renamed."""
    full = os.path.join(folder, name)
    if len(os.fsencode(full)) <= 100:
        s.bind(full)
        return
    short = name
    if len(os.fsencode(name)) > 60:
        short = '.cmdbd-%d.sock' % os.getpid()
        try:
            os.unlink(short, dir_fd=dfd)        # left by an earlier start with this process id
        except OSError:
            pass
    try:
        s.bind('/proc/self/fd/%d/%s' % (dfd, short))
    except OSError:
        # no /proc here: go through the folder and come back
        here = os.open('.', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            os.fchdir(dfd)
            try:
                s.bind(short)
            finally:
                os.fchdir(here)
        finally:
            os.close(here)
    if short != name:
        os.rename(short, name, src_dir_fd=dfd, dst_dir_fd=dfd)


def _raise_descriptors():
    """Every waiter holds a descriptor: lift the soft limit towards the hard one."""
    try:
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        want = 65536 if hard == resource.RLIM_INFINITY else min(hard, 65536)
        if soft != resource.RLIM_INFINITY and soft < want:
            resource.setrlimit(resource.RLIMIT_NOFILE, (want, hard))
    except (ImportError, OSError, ValueError):
        pass


def parse_args(args):
    import argparse
    p = argparse.ArgumentParser(prog='cmdbd.py', description='cmd-broker daemon')
    p.add_argument('--socket')
    p.add_argument('--max-age', type=float, default=300.0)
    p.add_argument('--max-results', type=int, default=256)
    p.add_argument('--max-bytes', type=int, default=67108864)
    p.add_argument('--max-result-bytes', type=int, default=8388608)
    p.add_argument('--join-max-age', type=float, default=900.0)
    p.add_argument('--max-tree-entries', type=int, default=50000)
    p.add_argument('--idle-exit', type=float, default=0.0)
    o = p.parse_args(args)
    for name in ('max_age', 'max_results', 'max_bytes', 'max_result_bytes', 'join_max_age',
                 'max_tree_entries', 'idle_exit'):
        v = getattr(o, name)
        if v != v or v < 0:
            p.error('--%s takes a number that is not negative' % name.replace('_', '-'))
    return o


def main(args):
    if 'CMDB_AUDIT_LOG' in os.environ:
        import cmdb_audit
        cmdb_audit.install()
    o = parse_args(args)
    server = Server(max_age=o.max_age, max_results=o.max_results, max_bytes=o.max_bytes,
                    max_result_bytes=o.max_result_bytes, join_max_age=o.join_max_age,
                    max_tree_entries=o.max_tree_entries, idle_exit=o.idle_exit)
    path = R.socket_path(o.socket)
    try:
        if not server.listen(path):
            sys.stderr.write('cmdbd: another daemon answers on %s\n' % path)
            return 5
    except OSError as e:
        sys.stderr.write('cmdbd: cannot listen on %s: %s\n' % (path, e.strerror or e))
        return 2
    _raise_descriptors()
    server.last_activity = time.monotonic()
    sys.stderr.write('cmdbd: listening\n')
    sys.stderr.flush()
    try:
        return server.serve()
    finally:
        server.unlisten()
