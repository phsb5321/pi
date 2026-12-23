#!/usr/bin/env python3
"""Canonical body, deterministic test and request key of req-cache (CONTRACT.md, sections 2 to 4).

  canonical_body(raw)   -> bytes | None     canonical form of a strict JSON body, None when it has none
  is_deterministic(raw) -> bool             strict JSON object with temperature equal to zero or a whole seed
  request_key(method, target, headers, body, mode='normalized', ignore=None) -> str (64 hex digits)
  DEFAULT_IGNORE                            the headers that never split requests, lower-case names

The proxy and the client library both take the key from request_key. Standard library only.
"""
import hashlib
import json
import re

DEFAULT_IGNORE = ('host', 'content-length', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te',
                  'trailer', 'upgrade', 'expect', 'accept-encoding', 'cache-control', 'pragma', 'traceparent',
                  'tracestate', 'x-request-id')
MODES = ('normalized', 'exact')
# Containers nested deeper than this have no canonical form here: such a body is keyed by its raw bytes.
# The limit is far below what the JSON scanner of Python 3.12 can follow, so the answer does not depend on
# how deep the caller's own stack is.
MAX_DEPTH = 4096

_BOM = b'\xef\xbb\xbf'
_ESCAPE = re.compile(r'[\x00-\x1f"\\]')
_RARE = re.compile(r'[\x00-\x1f]')
_ZERO = re.compile(r'-?0(?:\.0+)?(?:[eE][-+]?[0-9]+)?')
_WHOLE = re.compile(r'-?[0-9]+')
_MEMO_BYTES = 1 << 20
_END = object()


class _Number(str):
    """A number token, kept as it was written."""
    __slots__ = ()


def _constant(_name):
    raise ValueError('NaN and Infinity are not JSON')


def _object(pairs):
    members = dict(pairs)
    if len(members) != len(pairs):
        raise ValueError('an object holds a key twice')
    return members


_DECODER = json.JSONDecoder(object_pairs_hook=_object, parse_float=_Number, parse_int=_Number,
                            parse_constant=_constant, strict=True)


def _rare(match):
    return '\\u%04x' % ord(match.group())


def _quote(text):
    if _ESCAPE.search(text) is not None:
        text = (text.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\u000a').replace('\r', '\\u000d')
                .replace('\t', '\\u0009'))
        if _RARE.search(text) is not None:
            text = _RARE.sub(_rare, text)
    return '"' + text + '"'


def _canonical_text(root):
    """The canonical text of a parsed value. No recursion: the depth is held in a list."""
    out = []
    add = out.append
    stack = []
    node = root
    while True:
        kind = type(node)
        if kind is str:
            add(_quote(node))
        elif kind is _Number:
            add(node)
        elif kind is dict:
            if node:
                if len(stack) >= MAX_DEPTH:
                    raise ValueError('nested too deep')
                keys = iter(sorted(node))
                key = next(keys)
                add('{' + _quote(key) + ':')
                stack.append((keys, node))
                node = node[key]
                continue
            add('{}')
        elif kind is list:
            if node:
                if len(stack) >= MAX_DEPTH:
                    raise ValueError('nested too deep')
                items = iter(node)
                add('[')
                stack.append((items, None))
                node = next(items)
                continue
            add('[]')
        elif node is True:
            add('true')
        elif node is False:
            add('false')
        elif node is None:
            add('null')
        else:
            raise ValueError('not a JSON value')
        while stack:
            items, members = stack[-1]
            following = next(items, _END)
            if following is _END:
                stack.pop()
                add(']' if members is None else '}')
                continue
            if members is None:
                add(',')
                node = following
            else:
                add(',' + _quote(following) + ':')
                node = members[following]
            break
        else:
            return ''.join(out)


def _zero(value):
    return type(value) is _Number and _ZERO.fullmatch(value) is not None


def _whole(value):
    return type(value) is _Number and _WHOLE.fullmatch(value) is not None


def _analyze(raw):
    """(canonical form or None, deterministic) of a body."""
    if not isinstance(raw, (bytes, bytearray, memoryview)):
        raise TypeError('the body is bytes')
    if raw[:3] == _BOM:
        return None, False
    try:
        value = _DECODER.decode(str(raw, 'utf-8'))
        canonical = _canonical_text(value).encode('utf-8')
    except (ValueError, RecursionError, MemoryError):
        # ValueError covers bad UTF-8, bad JSON, a key twice, NaN, and a lone surrogate (it cannot be encoded)
        return None, False
    deterministic = type(value) is dict and (_zero(value.get('temperature')) or _whole(value.get('seed')))
    return canonical, deterministic


_last = (None, None, False)


def _analysis(raw):
    """_analyze with a memory of the last body, so that the key and the deterministic test of one request
    parse it once. Only the same object counts, and only bodies up to 1 MiB are remembered."""
    global _last
    last = _last
    if last[0] is raw:
        return last[1], last[2]
    canonical, deterministic = _analyze(raw)
    if type(raw) is bytes and len(raw) <= _MEMO_BYTES:
        _last = (raw, canonical, deterministic)
    return canonical, deterministic


def canonical_body(raw):
    """The canonical form of a strict JSON body, or None when the body is not strict JSON."""
    return _analysis(raw)[0]


def is_deterministic(raw):
    """True when the body is a strict JSON object whose top level has temperature equal to zero or a whole seed."""
    return _analysis(raw)[1]


def _octets(value):
    if isinstance(value, bytes):
        return value
    if isinstance(value, str):
        try:
            return value.encode('latin-1')
        except UnicodeEncodeError:
            return value.encode('utf-8', 'surrogatepass')
    return bytes(value)


_DEFAULT_IGNORE_SET = frozenset(name.encode('latin-1') for name in DEFAULT_IGNORE)
_ignore_sets = {}


def _ignore_set(ignore):
    if ignore is None:
        return _DEFAULT_IGNORE_SET
    names = tuple(ignore)
    try:
        return _ignore_sets[names]
    except KeyError:
        pass
    found = frozenset(_octets(name).strip(b' \t').lower() for name in names)
    if len(_ignore_sets) < 64:
        _ignore_sets[names] = found
    return found


def scope_headers(headers, ignore=None):
    """The headers that split requests: (lower-cased name, value) pairs as bytes, sorted by name, equal names
    in their order, without the names of the ignore list (None: DEFAULT_IGNORE; otherwise the whole list)."""
    ignored = _ignore_set(ignore)
    pairs = []
    for name, value in headers:
        name = _octets(name).lower()
        if name in ignored:
            continue
        pairs.append((name, _octets(value).strip(b' \t')))
    pairs.sort(key=_name)
    return pairs


def _name(pair):
    return pair[0]


def _field(digest, data):
    digest.update(len(data).to_bytes(8, 'big'))
    digest.update(data)


def request_key(method, target, headers, body, mode='normalized', ignore=None):
    """The key of a request, 64 hex digits. Equal for two requests exactly when the method, the target, the
    scope headers, the body (canonical forms, or raw bytes when there is no canonical form) and the key mode
    are equal. `ignore` is the whole ignore list of lower-case names; None stands for DEFAULT_IGNORE."""
    if mode not in MODES:
        raise ValueError('the key mode is normalized or exact')
    digest = hashlib.sha256(b'req-cache key 1\n')
    _field(digest, mode.encode('ascii'))
    _field(digest, _octets(method))
    _field(digest, _octets(target))
    pairs = scope_headers(headers, ignore)
    digest.update(len(pairs).to_bytes(8, 'big'))
    for name, value in pairs:
        _field(digest, name)
        _field(digest, value)
    canonical = canonical_body(body) if mode == 'normalized' else None
    if canonical is None:
        digest.update(b'R')
        _field(digest, body)
    else:
        digest.update(b'C')
        _field(digest, canonical)
    return digest.hexdigest()
