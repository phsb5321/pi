"""cmd-broker: what the client and the daemon share.

Section 4 of the contract (which requests are shareable), section 7 (the
environment), the socket path and the wire format.

The client imports this file on every call, so nothing is imported here that
the interpreter has not loaded already: `posix` and `sys` are built in.  The
module `os` alone costs more CPU than the rest of the client's work (it
builds two dozen abstract classes); it is loaded only when a request names a
path that has to be resolved.  A project file is read with the C scanner
behind `json`, not with the package (which loads `re`).
"""
import posix
import sys

ENC = sys.getfilesystemencoding()
ERR = sys.getfilesystemencodeerrors()
DEFPATH = '/bin:/usr/bin'                   # os.defpath

PROTO = b'CMDB1'
CONFIG_NAME = '.cmdbroker.json'
IGNORE = ('.git', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache')
ALLOW = (
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'LC_ALL',
    'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE', 'LC_NUMERIC', 'LC_TIME', 'TZ',
    'TERM', 'TMPDIR', 'NO_COLOR', 'FORCE_COLOR', 'CI', 'PYTHONHASHSEED',
    'PYTHONDONTWRITEBYTECODE', 'PYTHONIOENCODING', 'PYTHONUTF8', 'PYTHONPATH',
    'NODE_PATH', 'NODE_OPTIONS', 'NODE_ENV',
)
MAX_CONFIG = 1 << 20
DEFAULT_MAX_TREE_ENTRIES = 50000

_S_IFMT = 0o170000
_S_IFREG = 0o100000


def fsencode(text):
    return text.encode(ENC, ERR)


def fsdecode(data):
    return data.decode(ENC, ERR)


def socket_path(option=None, environ=None):
    """--socket, else CMDB_SOCKET, else the runtime folder, else /tmp."""
    if option:
        return option
    if environ is None:
        import os
        environ = os.environ
    p = environ.get('CMDB_SOCKET')
    if p:
        return p
    d = environ.get('XDG_RUNTIME_DIR')
    if d:
        return d + '/cmd-broker/sock'
    return '/tmp/cmd-broker-%d/sock' % posix.getuid()


# ---------------------------------------------------------------- project file

_NO_CONFIG = (None, (), (), ())


def _bad(why):
    return (why, (), (), ())


def load_config(cwd):
    """Read CONFIG_NAME of `cwd`.

    Returns (error, readonly, ignore, env).  error is None when there is no
    file or when the file is valid; a text when the file makes every request
    of the folder private.
    """
    try:
        fd = posix.open(cwd + '/' + CONFIG_NAME, posix.O_RDONLY | posix.O_NONBLOCK | posix.O_CLOEXEC)
    except FileNotFoundError:
        return _NO_CONFIG
    except OSError as e:
        return _bad('%s cannot be read: %s' % (CONFIG_NAME, e.strerror))
    try:
        st = posix.fstat(fd)
        if st.st_mode & _S_IFMT != _S_IFREG:
            return _bad('%s is no regular file' % CONFIG_NAME)
        if st.st_size > MAX_CONFIG:
            return _bad('%s is too large' % CONFIG_NAME)
        data = b''
        while True:
            chunk = posix.read(fd, 65536)
            if not chunk:
                break
            data += chunk
            if len(data) > MAX_CONFIG:
                return _bad('%s is too large' % CONFIG_NAME)
    except OSError as e:
        return _bad('%s cannot be read: %s' % (CONFIG_NAME, e.strerror))
    finally:
        posix.close(fd)
    return parse_config(data)


_WS = ' \t\n\r'


class _Scan:
    """What json's default decoder hands to the C scanner."""
    strict = True
    object_hook = None
    object_pairs_hook = None
    parse_float = float
    parse_int = int
    parse_constant = {'-Infinity': float('-inf'), 'Infinity': float('inf'), 'NaN': float('nan')}.__getitem__


def loads(text):
    """json.loads(text) for a str, with the same answers and the same refusals.

    The C scanner of `json` is called directly: the package `json` loads `re`
    and with it a dozen modules, which on the client's path costs several
    times the client's own work.  Without the C module the package is used.
    """
    try:
        from _json import make_scanner
    except ImportError:
        import json
        return json.loads(text)
    if text.startswith('\ufeff'):
        raise ValueError('a byte order mark')
    n = len(text)
    i = 0
    while i < n and text[i] in _WS:
        i += 1
    try:
        obj, end = make_scanner(_Scan)(text, i)
    except StopIteration:
        raise ValueError('no JSON value') from None
    while end < n and text[end] in _WS:
        end += 1
    if end != n:
        raise ValueError('text behind the JSON value')
    return obj


def parse_config(data):
    try:
        obj = loads(data.decode('utf-8'))
    except Exception:
        return _bad('%s is not valid JSON' % CONFIG_NAME)
    if type(obj) is not dict:
        return _bad('%s is no JSON object' % CONFIG_NAME)
    ver = obj.get('version', 1)
    if type(ver) is not int or ver != 1:
        return _bad('%s has a version other than 1' % CONFIG_NAME)
    ro = obj.get('readonly', [])
    ig = obj.get('ignore', [])
    en = obj.get('env', [])
    if type(ro) is not list or type(ig) is not list or type(en) is not list:
        return _bad('%s has a wrong type' % CONFIG_NAME)
    try:
        rules = []
        for item in ro:
            if type(item) is not list or not item:
                return _bad('%s: every readonly entry is a list of words' % CONFIG_NAME)
            for word in item:
                if type(word) is not str:
                    return _bad('%s: every readonly entry is a list of words' % CONFIG_NAME)
                word.encode('utf-8', 'surrogateescape')
            rules.append(tuple(item))
        for name in ig:
            if type(name) is not str:
                return _bad('%s: ignore is a list of names' % CONFIG_NAME)
            name.encode('utf-8', 'surrogateescape')
        for name in en:
            if type(name) is not str or not name or '=' in name or '\0' in name:
                return _bad('%s: env is a list of variable names' % CONFIG_NAME)
            name.encode('utf-8', 'surrogateescape')
    except UnicodeError:
        return _bad('%s holds text that cannot be encoded' % CONFIG_NAME)
    return (None, tuple(rules), tuple(ig), tuple(en))


# ------------------------------------------------------------- built-in rules

_PY_FLAGS = frozenset(('-I', '-B', '-E', '-s', '-S', '-u'))
_UT_FLAGS = frozenset(('-v', '--verbose', '-q', '--quiet', '-f', '--failfast',
                       '-b', '--buffer', '--locals'))
_UT_OPTS = frozenset(('-k', '-s', '-p', '-t', '--start-directory', '--pattern',
                      '--top-level-directory'))
_UT_LONG = ('--start-directory=', '--pattern=', '--top-level-directory=')
_NODE_FLAGS = frozenset(('--test', '--test-only', '--test-reporter=spec',
                         '--test-reporter=tap', '--test-reporter=dot',
                         '--experimental-strip-types', '--no-warnings',
                         '--enable-source-maps'))
_NODE_NUM = ('--test-concurrency=', '--test-timeout=', '--max-old-space-size=')
_NODE_TEXT = '--test-name-pattern='


def _digits(text):
    return bool(text) and text.isascii() and text.isdigit()


def _is_python(base):
    if base == 'python3' or base == 'python':
        return True
    return base.startswith('python3.') and _digits(base[8:])


def match_unittest(argv):
    n = len(argv)
    i = 1
    while i < n and argv[i] in _PY_FLAGS:
        i += 1
    if i + 1 >= n or argv[i] != '-m' or argv[i + 1] != 'unittest':
        return False
    i += 2
    while i < n:
        a = argv[i]
        if a in _UT_OPTS:
            if i + 1 >= n:
                return False
            i += 2
            continue
        if a in _UT_FLAGS or a.startswith(_UT_LONG):
            i += 1
            continue
        if a and a[0] != '-':
            i += 1          # `discover`, or the name of a module, class, method or file
            continue
        return False
    return True


def match_node_test(argv):
    """Every flag stands before the first file name (clarification 4): Node
    hands a flag behind a file name to the script and runs the file as a
    plain program, so `node file.js --test` is no test run."""
    seen = False
    files = False
    for a in argv[1:]:
        if a and a[0] != '-':
            files = True    # the name of a file: from here on only names of files
        elif files:
            return False    # a flag (or an empty word) behind a file name
        elif a == '--test':
            seen = True
        elif a in _NODE_FLAGS or a.startswith(_NODE_TEXT):
            pass
        elif a.startswith(_NODE_NUM):
            if not _digits(a[a.index('=') + 1:]):
                return False
        else:
            return False
    return seen


def match_rule(argv, readonly):
    """The name of the read-only rule that argv matches, or None."""
    base = argv[0].rpartition('/')[2]
    if _is_python(base):
        if match_unittest(argv):
            return 'unittest'
    elif base == 'node':
        if match_node_test(argv):
            return 'node-test'
    n = len(argv)
    for rule in readonly:
        k = len(rule)
        if k <= n and tuple(argv[:k]) == rule:
            return 'project'
    return None


# ------------------------------------------------------------------ the paths

def _join(a, b):
    """os.path.join(a, b)."""
    if b.startswith('/'):
        return b
    if not a or a.endswith('/'):
        return a + b
    return a + '/' + b


def _outside(text, cwd):
    import os               # only a request that names a path pays for this module
    p = os.path.realpath(_join(cwd, text))
    if cwd == '/':
        return False
    return not (p == cwd or p.startswith(cwd + '/'))


def _names_outside(word, cwd):
    if ('/' in word or word == '..') and _outside(word, cwd):
        return True
    k = word.find('=')
    if k >= 0:
        v = word[k + 1:]
        if ('/' in v or v == '..') and _outside(v, cwd):
            return True
    return False


def path_outside(argv, env, cwd):
    """The first argument or variable that names a path outside `cwd`
    (a real path), or None."""
    try:
        for a in argv[1:]:
            if _names_outside(a, cwd):
                return a
        for name in ('PYTHONPATH', 'NODE_PATH'):
            v = env.get(name)
            if v:
                for entry in v.split(':'):
                    if entry and _outside(entry, cwd):
                        return name
        v = env.get('NODE_OPTIONS')
        if v:
            for token in v.split():
                if _names_outside(token, cwd):
                    return 'NODE_OPTIONS'
    except (ValueError, OSError):
        return 'a path that cannot be resolved'
    return None


def _is_exe(path):
    try:
        st = posix.stat(path)
    except (OSError, ValueError):
        return False
    return st.st_mode & _S_IFMT == _S_IFREG and posix.access(path, posix.X_OK)


def which(name, path_value, cwd):
    """The executable file that `name` resolves to through PATH, as an
    absolute path (links not resolved), or None."""
    if not name:
        return None
    if '/' in name:
        p = _join(cwd, name)
        return p if _is_exe(p) else None
    if path_value is None:
        path_value = DEFPATH
    for d in path_value.split(':'):
        p = _join(_join(cwd, d or '.'), name)
        if _is_exe(p):
            return p
    return None


# ------------------------------------------------------------- classification

def classify(argv, cwd, env):
    """Points 2, 3 and 4 of section 4 for a request in the real path `cwd`.

    Returns (rule, reason, exe, config): rule is None when the request is
    private and `reason` says why; else rule is the rule's name, exe the
    executable and config the result of load_config.
    """
    cfg = load_config(cwd)
    if cfg[0] is not None:
        return None, cfg[0], None, cfg
    if not argv:
        return None, 'no command', None, cfg
    rule = match_rule(argv, cfg[1])
    if rule is None:
        return None, 'no read-only rule matches', None, cfg
    bad = path_outside(argv, env, cwd)
    if bad is not None:
        return None, 'a path outside the working directory: ' + bad, None, cfg
    exe = which(argv[0], env.get('PATH'), cwd)
    if exe is None:
        return None, 'argv[0] is no executable file on PATH', None, cfg
    return rule, '', exe, cfg


def allowed_env(environ, extra=(), project=()):
    """The allowlisted part of `environ` (section 7)."""
    out = {}
    for names in (ALLOW, extra, project):
        for name in names:
            v = environ.get(name)
            if v is not None:
                out[name] = v
    return out


# ------------------------------------------------------------ the wire format
#
# request:  b'CMDB1 KIND LENGTH\n' + LENGTH bytes;  KIND is run, status or stop
#   run body: fields joined by NUL: cwd, umask (octal), argc, argv..., NAME=value...
# answer:   b'R shared|cached RUN-ID STATUS NOUT NERR\n' + NOUT bytes + NERR bytes
#           b'P REASON\n'      the daemon answers "private"
#           b'S LENGTH\n' + LENGTH bytes of JSON
#           b'K\n'             stop was heard
# The daemon closes the connection after its answer.

def encode_run(argv, cwd, env, umask):
    parts = [cwd, '%o' % umask, '%d' % len(argv)]
    parts.extend(argv)
    for name in sorted(env):
        parts.append(name + '=' + env[name])
    body = '\0'.join(parts).encode(ENC, ERR)
    return b'CMDB1 run %d\n' % len(body) + body


def parse_run(body):
    parts = body.decode(ENC, ERR).split('\0')
    cwd = parts[0]
    umask = int(parts[1], 8)
    n = int(parts[2])
    argv = parts[3:3 + n]
    if n < 1 or len(argv) != n or not 0 <= umask <= 0o777:
        raise ValueError('bad request')
    env = {}
    for item in parts[3 + n:]:
        name, sep, value = item.partition('=')
        if not sep or not name:
            raise ValueError('bad request')
        env[name] = value
    return argv, cwd, env, umask
