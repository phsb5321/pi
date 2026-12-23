"""cmd-broker: the audit hook of section 8.

When the variable CMDB_AUDIT_LOG names a file, install() adds an audit hook
that appends one line to it for each of the three audit events that mean a
signal was sent.  The names are put together from parts, so that a search of
the sources for those calls finds only real calls.

The client loads this file on every call while a suite runs, so it imports
what the interpreter has loaded already and nothing else: `posix`, not `os`.
"""
import posix
import sys

_EVENTS = frozenset((
    'os.' + 'ki' + 'll',
    'os.' + 'ki' + 'llpg',
    'signal.' + 'pthread_' + 'ki' + 'll',
))
_FLAGS = posix.O_WRONLY | posix.O_APPEND | posix.O_CREAT | posix.O_CLOEXEC


def install():
    path = posix.environ.get(b'CMDB_AUDIT_LOG')
    if not path:
        return False
    events = _EVENTS

    def hook(event, args):
        if event in events:
            try:
                line = '%d %s %r %r\n' % (posix.getpid(), event, args, sys.argv[:3])
                fd = posix.open(path, _FLAGS, 0o600)
                try:
                    posix.write(fd, line.encode('utf-8', 'backslashreplace'))
                finally:
                    posix.close(fd)
            except OSError:
                pass

    sys.addaudithook(hook)
    return True
