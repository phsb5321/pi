"""cmd-broker: the tree hash (section 5 of the contract).

tree_hash() covers, for every entry under the root that is not ignored: the
relative path, the type and the permission bits; for a regular file also the
modification time in nanoseconds, the size and the SHA-256 of the content;
for a symbolic link its target.  The modification time of a folder is left
out.  The root itself is no entry.

The content cache.  A file's content hash is kept under (device, inode) with
its size, modification time and change time, and only when both times lay at
least 2 seconds before the moment the read began.  It is used only while all
five values are unchanged.  A change after the read moves the change time
past that moment, so it is seen; in every other case the file is read again.
"""
import hashlib
import os
import time

_S_IFMT = 0o170000
_S_IFREG = 0o100000
_S_IFDIR = 0o040000
_S_IFLNK = 0o120000

TRUST_NS = 2_000_000_000
CACHE_LIMIT = 200000


class TreeError(Exception):
    """The tree cannot be shared."""


def _show(path):
    return os.fsdecode(path)


def _content(path, cache):
    """(stat of the open file, SHA-256 of its content)."""
    t_read = time.time_ns()
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError as e:
        raise TreeError('cannot read %s: %s' % (_show(path), e.strerror))
    try:
        st = os.fstat(fd)
        if st.st_mode & _S_IFMT != _S_IFREG:
            raise TreeError('%s changed while it was read' % _show(path))
        h = hashlib.sha256()
        while True:
            chunk = os.read(fd, 1 << 20)
            if not chunk:
                break
            h.update(chunk)
    except OSError as e:
        raise TreeError('cannot read %s: %s' % (_show(path), e.strerror))
    finally:
        os.close(fd)
    digest = h.digest()
    if cache is not None:
        key = (st.st_dev, st.st_ino)
        limit = t_read - TRUST_NS
        if st.st_mtime_ns <= limit and st.st_ctime_ns <= limit:
            if len(cache) >= CACHE_LIMIT:
                cache.clear()
            cache[key] = (st.st_size, st.st_mtime_ns, st.st_ctime_ns, digest)
        else:
            cache.pop(key, None)
    return st, digest


def split_ignore(names):
    """(base names, relative paths) as bytes, from the built-in list plus `names`."""
    import cmdb_rules
    base = set()
    paths = set()
    for name in cmdb_rules.IGNORE + tuple(names):
        b = os.fsencode(name)
        while b.startswith(b'./'):
            b = b[2:]
        b = b.rstrip(b'/')
        if not b:
            continue
        if b'/' in b:
            paths.add(b)
        else:
            base.add(b)
    return frozenset(base), frozenset(paths)


def tree_hash(root, ignore=(), max_entries=50000, cache=None):
    """The tree hash of `root` as hex.  Raises TreeError when an entry cannot
    be read or when there are more than `max_entries` entries."""
    names, paths = split_ignore(ignore)
    h = hashlib.sha256()
    update = h.update
    count = 0
    stack = [(os.fsencode(root), b'')]
    while stack:
        folder, rel = stack.pop()
        try:
            with os.scandir(folder) as it:
                entries = sorted(it, key=_name)
        except OSError as e:
            raise TreeError('cannot read %s: %s' % (_show(folder), e.strerror))
        below = []
        for entry in entries:
            name = entry.name
            if name in names:
                continue
            r = rel + name
            if paths and r in paths:
                continue
            count += 1
            if count > max_entries:
                raise TreeError('more than %d entries' % max_entries)
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError as e:
                raise TreeError('cannot read %s: %s' % (_show(entry.path), e.strerror))
            kind = st.st_mode & _S_IFMT
            if kind == _S_IFREG:
                hit = None
                if cache is not None:
                    hit = cache.get((st.st_dev, st.st_ino))
                    if hit is not None and not (hit[0] == st.st_size and hit[1] == st.st_mtime_ns
                                                and hit[2] == st.st_ctime_ns):
                        hit = None
                if hit is not None:
                    digest = hit[3]
                else:
                    st, digest = _content(entry.path, cache)
                update(b'F\0%s\0%o\0%d\0%d\0' % (r, st.st_mode & 0o7777, st.st_mtime_ns, st.st_size))
                update(digest)
            elif kind == _S_IFDIR:
                update(b'D\0%s\0%o\0' % (r, st.st_mode & 0o7777))
                below.append((entry.path, r + b'/'))
            elif kind == _S_IFLNK:
                try:
                    target = os.readlink(entry.path)
                except OSError as e:
                    raise TreeError('cannot read %s: %s' % (_show(entry.path), e.strerror))
                update(b'L\0%s\0%o\0%s\0' % (r, st.st_mode & 0o7777, target))
            else:
                update(b'O\0%s\0%o\0%o\0' % (r, kind, st.st_mode & 0o7777))
        below.reverse()
        stack.extend(below)
    return h.hexdigest()


def _name(entry):
    return entry.name
