"""cmd-broker client (section 2 of the contract).

Everything here runs on every call of `cmdb.py`, and a call has to cost as
little as the interpreter lets it.  So nothing is imported that the
interpreter has not loaded already: `posix`, `sys` and `time` are built in,
and so is the C module behind `socket` on most builds.  `os` is not loaded
(it builds two dozen abstract classes at its import): the system calls come
from `posix`, the environment is decoded here.  The process leaves with
`_exit` or `execv`, so the interpreter never takes itself down.

`request()` is the same call as a function, for a program that keeps the
client in its own process.
"""
import posix
import sys
import time

import cmdb_rules as R

try:
    import _socket as S
except ImportError:                                     # pragma: no cover
    import socket as S

USAGE = """usage:
  cmdb.py run [--socket PATH] [--timeout SECONDS] [--env NAME]... [--private] [--explain] -- ARGV...
  cmdb.py status [--socket PATH]
  cmdb.py stop [--socket PATH]
  cmdb.py classify [--private] [--env NAME]... -- ARGV...
  cmdb.py treehash [--max-tree-entries N] [DIR]
"""

EX_USAGE = 2
EX_NO_DAEMON = 3
EX_TREE = 4
EX_TIMEOUT = 124
STATUS_WAIT = 60.0


class Broken(Exception):
    """The daemon broke the protocol or went away."""


def _say(text):
    try:
        posix.write(2, text.encode('utf-8', 'backslashreplace'))
    except OSError:
        pass


def _leave(code):
    """End the process at once.  The client writes with write(2) only and
    buffers nothing, so the interpreter's own shutdown has nothing left to
    do; skipping it saves CPU on every call."""
    posix._exit(code)


def _usage(why):
    _say('cmdb: %s\n%s' % (why, USAGE))
    _leave(EX_USAGE)


# ------------------------------------------------------------------ arguments

class Options:
    __slots__ = ('socket', 'timeout', 'timeout_text', 'env', 'private', 'explain')

    def __init__(self):
        self.socket = None
        self.timeout = None
        self.timeout_text = ''
        self.env = []
        self.private = False
        self.explain = False


def parse_run(args):
    """The options before `--` and the command after it."""
    o = Options()
    i = 0
    n = len(args)
    while i < n:
        a = args[i]
        if a == '--':
            i += 1
            break
        if a == '--private':
            o.private = True
        elif a == '--explain':
            o.explain = True
        elif a in ('--socket', '--timeout', '--env'):
            if i + 1 >= n:
                _usage('%s needs a value' % a)
            _option(o, a, args[i + 1])
            i += 1
        elif a.startswith(('--socket=', '--timeout=', '--env=')):
            name, _, value = a.partition('=')
            _option(o, name, value)
        elif a.startswith('-'):
            _usage('unknown option %s' % a)
        else:
            break                       # no `--`: the command starts here
        i += 1
    argv = args[i:]
    if not argv:
        _usage('no command after --')
    return o, argv


def _option(o, name, value):
    if name == '--socket':
        o.socket = value
    elif name == '--env':
        if not value or '=' in value:
            _usage('--env takes the name of a variable')
        o.env.append(value)
    else:
        try:
            t = float(value)
        except ValueError:
            t = -1.0
        if not 0 <= t < 1e9:
            _usage('--timeout takes a number of seconds')
        o.timeout = t
        o.timeout_text = value


def _socket_option(args, what):
    path = None
    i = 0
    while i < len(args):
        a = args[i]
        if a == '--socket' and i + 1 < len(args):
            path = args[i + 1]
            i += 2
        elif a.startswith('--socket='):
            path = a[9:]
            i += 1
        else:
            _usage('%s takes only --socket PATH' % what)
    return R.socket_path(path, environment())


# ---------------------------------------------------------------- environment

_COERCED = ('C.UTF-8', 'C.utf8', 'UTF-8')


def environment():
    """The caller's environment as text: what `os.environ` would hold, without
    loading `os` and without what the interpreter added at its start.

    In the C locale and without LC_ALL, Python sets LC_CTYPE for itself and
    for its children.  The caller did not ask for that, so the variable goes
    back to what the caller had, in the mapping that is returned and in the
    process itself (a private run inherits it): /proc/self/environ still
    holds the environment as it was given to this process.
    """
    enc = R.ENC
    err = R.ERR
    env = {k.decode(enc, err): v.decode(enc, err) for k, v in posix.environ.items()}
    v = env.get('LC_CTYPE')
    if v not in _COERCED or env.get('LC_ALL'):
        return env
    try:
        fd = posix.open('/proc/self/environ', posix.O_RDONLY | posix.O_CLOEXEC)
    except OSError:
        return env
    try:
        raw = b''
        while True:
            chunk = posix.read(fd, 1 << 16)
            if not chunk:
                break
            raw += chunk
    except OSError:
        return env
    finally:
        posix.close(fd)
    was = None
    for item in raw.split(b'\0'):
        if item.startswith(b'LC_CTYPE='):
            was = item[9:]
            break
    if was is None:
        del env['LC_CTYPE']
        posix.environ.pop(b'LC_CTYPE', None)            # `os.environ`, if it is ever loaded, shows the same
        posix.unsetenv(b'LC_CTYPE')
    elif was.decode(enc, err) != v:
        env['LC_CTYPE'] = was.decode(enc, err)
        posix.environ[b'LC_CTYPE'] = was
        posix.putenv(b'LC_CTYPE', was)
    return env


def stdin_shareable():
    """Point 6 of section 2: a terminal or /dev/null."""
    try:
        st = posix.fstat(0)
    except OSError:
        return False
    if st.st_mode & 0o170000 != 0o020000:
        return False
    if st.st_rdev == posix.makedev(1, 3):
        return True
    try:
        return posix.isatty(0)
    except OSError:
        return False


def decide(o, argv, cwd, env):
    """(rule, reason, exe, config) for this call: points 1 to 4 of section 4."""
    if o.private:
        return None, 'the option --private', None, None
    if 'CMDB_PRIVATE' in env:
        return None, 'the variable CMDB_PRIVATE is set', None, None
    if cwd is None:
        return None, 'the working directory cannot be read', None, None
    rule, why, exe, cfg = R.classify(argv, cwd, env)
    if rule is None:
        return None, why, None, cfg
    if not stdin_shareable():
        return None, 'standard input is neither a terminal nor /dev/null', None, cfg
    return rule, '', exe, cfg


def _cwd():
    try:
        return posix.getcwd()
    except OSError:
        return None


# ---------------------------------------------------------------- private run

def run_private(argv, env):
    """Replace this process with the command.  Never returns."""
    try:
        import _signal
        _signal.signal(_signal.SIGPIPE, _signal.SIG_DFL)   # Python ignores these two
        _signal.signal(_signal.SIGXFSZ, _signal.SIG_DFL)   # at its start; hand them back
    except (ImportError, AttributeError, OSError, ValueError):
        pass
    name = argv[0]
    if '/' in name:
        candidates = [name]
    else:
        path = env.get('PATH')
        if path is None:
            path = R.DEFPATH
        candidates = [(d or '.') + '/' + name for d in path.split(':')]
    failure = None
    for cand in candidates:
        try:
            posix.execv(cand, argv)
        except OSError as e:
            if e.errno == 8:                            # ENOEXEC: a script without a first line
                try:
                    posix.execv('/bin/sh', ['/bin/sh', cand] + argv[1:])
                except OSError as e2:
                    failure = e2
            elif e.errno in (2, 20):                    # ENOENT, ENOTDIR
                if failure is None:
                    failure = e
            else:
                failure = e
        except ValueError as e:                         # an empty name, a NUL byte
            failure = OSError(2, str(e))
    code = 127 if failure is None or failure.errno in (2, 20) else 126
    _say('cmdb: %s: %s\n' % (name, failure.strerror if failure is not None else 'not found'))
    _leave(code)


def _explain(o, kind, text):
    if o.explain:
        _say('cmdb: %s: %s\n' % (kind, text))


def fallback(o, argv, why, env):
    _explain(o, 'fallback', why)
    run_private(argv, env)


# ----------------------------------------------------------------- the socket

def connect(path):
    """A connected socket to the daemon; OSError when nobody answers.

    A path longer than a socket address can hold is reached through
    /proc/self/fd, else through its folder.
    """
    s = S.socket(S.AF_UNIX, S.SOCK_STREAM)
    try:
        if len(path.encode(R.ENC, R.ERR)) <= 100:
            s.connect(path)
        else:
            _connect_long(s, path)
        cred = s.getsockopt(S.SOL_SOCKET, S.SO_PEERCRED, 12)
        if int.from_bytes(cred[4:8], sys.byteorder) != posix.getuid():
            raise OSError(1, 'the daemon runs under another user')
    except BaseException:
        s.close()
        raise
    return s


def _connect_long(s, path):
    fd = posix.open(path, posix.O_PATH | posix.O_CLOEXEC)       # ENOENT: no daemon
    try:
        try:
            s.connect('/proc/self/fd/%d' % fd)
            return
        except ConnectionRefusedError:
            raise
        except OSError:
            pass                                        # no /proc here: go through the folder
    finally:
        posix.close(fd)
    folder, sep, name = path.rpartition('/')
    here = posix.open('.', posix.O_RDONLY | posix.O_DIRECTORY | posix.O_CLOEXEC)
    try:
        posix.chdir(folder or ('/' if sep else '.'))
        try:
            s.connect(name)
        finally:
            posix.fchdir(here)
    finally:
        posix.close(here)


def _recv(s, n, deadline):
    if deadline is not None:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError()
        s.settimeout(left)
    return s.recv(n)


def _recv_into(s, view, deadline):
    if deadline is not None:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError()
        s.settimeout(left)
    return s.recv_into(view)


def _read_n(s, have, n, deadline):
    if len(have) > n:
        raise Broken('more bytes than the answer announced')
    if len(have) == n:
        return have                                     # the first read brought everything: no copy
    buf = bytearray(n)
    pos = len(have)
    buf[:pos] = have
    view = memoryview(buf)
    while pos < n:
        k = _recv_into(s, view[pos:], deadline)
        if not k:
            raise Broken('the daemon went away before the whole answer')
        pos += k
    return buf


def read_answer(s, deadline=None):
    """One whole answer of the daemon, or Broken / TimeoutError / OSError."""
    buf = b''
    while True:
        i = buf.find(b'\n')
        if i >= 0:
            break
        if len(buf) > 4096:
            raise Broken('the answer has no first line')
        chunk = _recv(s, 65536, deadline)
        if not chunk:
            raise Broken('the daemon went away before the whole answer')
        buf += chunk
    head = buf[:i].split(b' ')
    rest = buf[i + 1:]
    kind = head[0]
    try:
        if kind == b'R' and len(head) == 6 and head[1] in (b'shared', b'cached'):
            status = int(head[3])
            nout = int(head[4])
            nerr = int(head[5])
            if not (0 <= status <= 255 and nout >= 0 and nerr >= 0 and head[2]):
                raise Broken('a result with wrong numbers')
            body = _read_n(s, rest, nout + nerr, deadline)
            return ('R', head[1].decode('ascii'), head[2].decode('ascii', 'replace'), status, body, nout)
        if kind == b'P':
            return ('P', b' '.join(head[1:]).decode('utf-8', 'replace'))
        if kind == b'S' and len(head) == 2:
            n = int(head[1])
            if n < 0:
                raise Broken('a status with a wrong length')
            return ('S', bytes(_read_n(s, rest, n, deadline)))
        if kind == b'K' and len(head) == 1:
            return ('K',)
    except ValueError:
        pass
    raise Broken('an answer that is not understood')


def _write_all(fd, view):
    try:
        while len(view):
            n = posix.write(fd, view)
            view = view[n:]
    except OSError:
        pass


def _close(s):
    try:
        s.close()
    except OSError:
        pass


def _reason(e):
    return e.strerror or str(e) or type(e).__name__


def exchange(request_bytes, path, timeout=None):
    """Send one `run` request to the daemon on `path` and wait for the answer.

    Returns (answer, '') with answer = ('R', how, run id, status, body, nout)
    when a whole result arrived, else (None, reason): then the caller runs
    the command itself.  TimeoutError when `timeout` seconds after the
    request was sent no whole result is there.
    """
    try:
        s = connect(path)
    except OSError as e:
        return None, 'no daemon answers on the socket: ' + _reason(e)
    try:
        s.sendall(request_bytes)
        deadline = None if timeout is None else time.monotonic() + timeout
        answer = read_answer(s, deadline)
    except TimeoutError:
        raise
    except Broken as e:
        return None, str(e)
    except OSError as e:
        return None, 'the daemon went away: ' + _reason(e)
    finally:
        _close(s)
    if answer[0] == 'P':
        return None, 'the daemon answered private: ' + answer[1]
    if answer[0] != 'R':
        return None, 'an answer that is not understood'
    return answer, ''


# -------------------------------------------------------------------- the run

def cmd_run(args):
    o, argv = parse_run(args)
    env = environment()
    cwd = _cwd()
    rule, why, exe, cfg = decide(o, argv, cwd, env)
    if rule is None:
        _explain(o, 'private', why)
        run_private(argv, env)
    mask = posix.umask(0o077)
    posix.umask(mask)
    request_bytes = R.encode_run(argv, cwd, R.allowed_env(env, o.env, cfg[3]), mask)
    try:
        answer, why = exchange(request_bytes, R.socket_path(o.socket, env), o.timeout)
    except TimeoutError:
        _say('cmdb: timed out after %s s\n' % o.timeout_text)
        _leave(EX_TIMEOUT)
    if answer is None:
        fallback(o, argv, why, env)
    _, how, run_id, status, body, nout = answer
    _explain(o, how, run_id)
    view = memoryview(body)
    _write_all(1, view[:nout])
    _write_all(2, view[nout:])
    _leave(status)


def _ask(path, kind, want):
    try:
        s = connect(path)
    except OSError as e:
        return None, _reason(e)
    try:
        s.sendall(b'CMDB1 %s 0\n' % kind)
        answer = read_answer(s, time.monotonic() + STATUS_WAIT)
    except (OSError, Broken) as e:
        return None, _reason(e) if isinstance(e, OSError) else str(e)
    finally:
        _close(s)
    if answer[0] != want:
        return None, 'an answer that is not understood'
    return answer, ''


def cmd_status(args):
    path = _socket_option(args, 'status')
    answer, why = _ask(path, b'status', 'S')
    if answer is None:
        _say('cmdb: no daemon answers on %s: %s\n' % (path, why))
        _leave(EX_NO_DAEMON)
    _write_all(1, memoryview(answer[1].rstrip(b'\n') + b'\n'))
    _leave(0)


def cmd_stop(args):
    path = _socket_option(args, 'stop')
    answer, why = _ask(path, b'stop', 'K')
    if answer is None:
        _say('cmdb: no daemon answers on %s: %s\n' % (path, why))
        _leave(EX_NO_DAEMON)
    _leave(0)


def cmd_classify(args):
    o, argv = parse_run(args)
    env = environment()
    cwd = _cwd()
    rule, why, exe, cfg = decide(o, argv, cwd, env)
    if rule is not None:
        import cmdb_tree
        try:
            cmdb_tree.tree_hash(cwd, cfg[2], R.DEFAULT_MAX_TREE_ENTRIES)
        except cmdb_tree.TreeError as e:
            rule = None
            why = 'the tree cannot be shared: %s' % e
    if rule is None:
        line = 'private %s\n' % why
    else:
        line = 'readonly %s\n' % rule
    _write_all(1, memoryview(line.encode('utf-8', 'backslashreplace')))
    _leave(0)


def cmd_treehash(args):
    limit = R.DEFAULT_MAX_TREE_ENTRIES
    folder = None
    i = 0
    while i < len(args):
        a = args[i]
        if a == '--max-tree-entries' and i + 1 < len(args):
            value = args[i + 1]
            i += 2
        elif a.startswith('--max-tree-entries='):
            value = a.partition('=')[2]
            i += 1
        elif a == '--' and i + 1 < len(args) and folder is None:
            folder = args[i + 1]
            i += 2
            continue
        elif a.startswith('-') or folder is not None:
            _usage('treehash takes one folder')
            continue
        else:
            folder = a
            i += 1
            continue
        if not (value.isascii() and value.isdigit()):
            _usage('--max-tree-entries takes a number')
        limit = int(value)
    import os
    import cmdb_tree
    try:
        root = os.path.realpath(folder if folder is not None else '.')
        cfg = R.load_config(root)
        digest = cmdb_tree.tree_hash(root, cfg[2], limit)
    except (cmdb_tree.TreeError, OSError, ValueError) as e:
        _say('cmdb: the tree cannot be shared: %s\n' % e)
        _leave(EX_TREE)
    _write_all(1, memoryview((digest + '\n').encode('ascii')))
    _leave(0)


def main(args):
    if b'CMDB_AUDIT_LOG' in posix.environ:
        import cmdb_audit
        cmdb_audit.install()
    if not args:
        _usage('no subcommand')
    sub = args[0]
    rest = args[1:]
    if sub == 'run':
        cmd_run(rest)
    elif sub == 'classify':
        cmd_classify(rest)
    elif sub == 'status':
        cmd_status(rest)
    elif sub == 'stop':
        cmd_stop(rest)
    elif sub == 'treehash':
        cmd_treehash(rest)
    elif sub in ('-h', '--help', 'help'):
        _write_all(1, memoryview(USAGE.encode('ascii')))
        _leave(0)
    else:
        _usage('unknown subcommand %s' % sub)


# --------------------------------------------------- the same, as a function

def _umask():
    """The file mode mask of this process, read without moving it: a program
    with threads must not change its mask, not even for a moment."""
    try:
        with open('/proc/self/status', 'rb') as f:
            for line in f:
                if line.startswith(b'Umask:'):
                    return int(line.split()[1], 8)
    except (OSError, ValueError, IndexError):
        pass
    mask = posix.umask(0o077)
    posix.umask(mask)
    return mask


def _own_run(argv, cwd, env):
    """The command, run by this process for itself: standard input from
    /dev/null, output and error captured in full, no limit of time.  Nothing
    is ever sent to the child."""
    import subprocess
    try:
        p = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError as e:
        code = 127 if e.errno in (2, 20) else 126
        return code, b'', ('cmdb: %s: %s\n' % (argv[0], e.strerror)).encode('utf-8', 'backslashreplace')
    out, err = p.communicate()
    code = p.returncode
    return (128 - code if code < 0 else code), out, err


def request(argv, cwd=None, env=None, socket=None, timeout=None, env_names=(), private=False):
    """`cmdb.py run -- ARGV...` as a function: (status, output, error).

    For a program that runs many commands and holds the client in its own
    process, so that no interpreter is started per command.  `argv` is the
    command, `cwd` its folder (default: the current one), `env` the caller's
    whole environment (default: this process's).  `socket`, `timeout`,
    `env_names` and `private` are the options --socket, --timeout, --env and
    --private.  A shareable request is sent to the daemon; in every other
    case (private, no daemon, the daemon answers private, a broken answer)
    the command is run by this process, with the whole environment, exactly
    once.  Standard input of the command is /dev/null in both cases.  A
    child that was ended by signal N gives 128 + N.  TimeoutError when
    `timeout` seconds pass without a result: the command is not run then.
    """
    import os
    argv = list(argv)
    if env is None:
        env = dict(os.environ)
    cwd = os.path.realpath(os.getcwd() if cwd is None else cwd)
    rule = None
    if argv and not private and 'CMDB_PRIVATE' not in env:
        rule, why, exe, cfg = R.classify(argv, cwd, env)
    if rule is not None:
        request_bytes = R.encode_run(argv, cwd, R.allowed_env(env, env_names, cfg[3]), _umask())
        answer, why = exchange(request_bytes, R.socket_path(socket, env), timeout)
        if answer is not None:
            body = answer[4]
            nout = answer[5]
            return answer[3], bytes(body[:nout]), bytes(body[nout:])
    return _own_run(argv, cwd, env)
