"""Reject stale/mixed shared host distributions. Never generate or repair a manifest."""
import hashlib
import json
import os
from pathlib import Path
import sys


def require(ok, why):
    if not ok:
        raise ValueError(why)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check(root, pins):
    raw = pins.read_bytes()
    require(digest(raw) == '5e81ce66931d89abad0d888817a233a2d44439d29dacda9715156b74493f1e03', 'source pins changed')
    expected = {path: h for h, path in (line.split() for line in raw.decode().splitlines())}
    top = root / 'dist'
    nested = root / 'node_modules/@earendil-works/pi-coding-agent/dist'

    def pair(name):
        a, b = top / name, nested / name
        require(a.is_file() and b.is_file() and not a.is_symlink() and not b.is_symlink(), name)
        data = a.read_bytes()
        require(data and data == b.read_bytes(), 'dist mismatch: ' + name)
        return data

    authority = 'ops/seat-authority/desktop-seat-authority.mjs'
    require(digest(pair('desktop-seat-authority.mjs')) == expected[authority], 'wrong authority')
    pair('relay/pi-relay')
    require(all(os.access(d / 'relay/pi-relay', os.X_OK) for d in (top, nested)), 'relay not executable')
    prefix = 'packages/coding-agent/src/'
    for path, sha in expected.items():
        if not path.startswith(prefix):
            continue
        js = path[len(prefix):-3] + '.js'
        pair(js)
        source_map = json.loads(pair(js + '.map'))
        source = os.path.relpath(path, 'packages/coding-agent/dist/' + os.path.dirname(js))
        require(source_map['file'] == Path(js).name and source_map['sources'] == [source], 'wrong map: ' + js)
        contents = source_map['sourcesContent']
        require(len(contents) == 1 and digest(contents[0].encode()) == sha, 'stale map: ' + js)


if __name__ == '__main__':
    check(Path(sys.argv[1]), Path(sys.argv[2]))
