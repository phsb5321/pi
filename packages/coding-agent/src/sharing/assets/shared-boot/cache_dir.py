#!/usr/bin/env python3
"""A compile cache directory keyed by the content of the code (contract C10, addendum 1, K1 to K5).

  python3 -I -B cache_dir.py ROOT TREE [TREE ...]

Prints one line, the directory to give Node as NODE_COMPILE_CACHE: the absolute form of
ROOT, a slash, "k-" and 32 lowercase hex digits. The digits depend on the content of every
regular file of every TREE and on nothing else, so code that changed never meets the
compile cache of the code it was before. Nothing is created or changed: Node makes the
directory. Exit code 0; 1 when a TREE cannot be read; 2 for a wrong command line.
"""
import errno
import hashlib
import os
import stat
import sys

PIECE = 65536  # bytes read at a time (K5)
USAGE = "usage: cache_dir.py ROOT TREE [TREE ...]\n"


def _file_line(j, relative, path):
    """K2: the line of one regular file; the file is read in pieces."""
    digest = hashlib.sha256()
    size = 0
    # O_NONBLOCK: a name that stopped being a regular file is refused, never waited for
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0))
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, "not a regular file", os.fsdecode(path))
        while True:
            piece = os.read(fd, PIECE)
            if not piece:
                break
            size += len(piece)
            digest.update(piece)
    finally:
        os.close(fd)
    return b"%d\0%s\0%d\0%s\n" % (j, relative, size, digest.hexdigest().encode("ascii"))


def _tree_lines(j, tree):
    """K2: (relative path, line) of every regular file of the j-th TREE.

    K17: a link to a directory is followed, as Node follows it when it loads code. A directory
    whose real path was already entered in the walk of this TREE is not entered again; so that
    this does not depend on the order in which the system lists a directory, the directories of
    one directory are entered in the order of their names, each with everything under it before
    the next.
    """
    top = os.stat(tree)  # K3: a TREE that does not exist, a broken link
    if stat.S_ISREG(top.st_mode):
        name = os.path.basename(tree)
        return [(name, _file_line(j, name, tree))]
    if not stat.S_ISDIR(top.st_mode):
        raise OSError(errno.EINVAL, "neither a regular file nor a directory", os.fsdecode(tree))
    found = []
    entered = set()
    pending = [(tree, b"", os.path.realpath(tree))]
    while pending:
        directory, prefix, real = pending.pop()
        if real in entered:
            continue
        entered.add(real)
        below = []
        with os.scandir(directory) as items:
            for item in items:
                relative = prefix + item.name
                if item.is_symlink():
                    target = os.stat(item.path)  # K3: a broken link
                    if stat.S_ISREG(target.st_mode):
                        found.append((relative, _file_line(j, relative, item.path)))
                    elif stat.S_ISDIR(target.st_mode):
                        below.append((relative, item.path, os.path.realpath(item.path)))
                    # other kinds are left out
                elif item.is_dir(follow_symlinks=False):
                    below.append((relative, item.path, os.path.join(real, item.name)))
                elif item.is_file(follow_symlinks=False):
                    found.append((relative, _file_line(j, relative, item.path)))
        below.sort(reverse=True)  # the last one pushed is entered first
        for relative, path, real_below in below:
            pending.append((path, relative + b"/", real_below))
    return found


def keyed_dir(root, trees):
    """K4: the directory for these trees under `root`; OSError when a tree cannot be read."""
    if isinstance(trees, (str, bytes, os.PathLike)):
        trees = [trees]
    whole = hashlib.sha256()
    for j, tree in enumerate(trees):
        for _relative, line in sorted(_tree_lines(j, os.fsencode(tree))):
            whole.update(line)
    return os.path.abspath(os.fsdecode(root)) + "/k-" + whole.hexdigest()[:32]


def main(argv):
    if len(argv) < 2:
        sys.stderr.write(USAGE)
        return 2
    try:
        found = keyed_dir(argv[0], argv[1:])
    except OSError as error:
        text = " ".join(str(error).split())
        sys.stderr.write("cache_dir.py: " + text.encode("utf-8", "backslashreplace").decode("utf-8") + "\n")
        return 1
    sys.stdout.buffer.write(os.fsencode(found) + b"\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
