#!/usr/bin/env python3
"""Client library of req-cache (CONTRACT.md, section 11).

    client = Client('http://127.0.0.1:8080', upstream_url='http://127.0.0.1:9000', timeout=60.0)
    answer = client.post('/v1/chat/completions', body, headers)       # .status .headers .body .cache
    stream = client.post_stream('/v1/chat/completions', body, headers)
    for piece in stream: ...                                           # .status .headers .cache .close()

The client keeps its connection to the proxy open between requests. When the proxy cannot be reached (the
connection is refused, or it ends before any byte of an answer) and upstream_url is given, the request goes
to the upstream directly and .cache is 'direct'. After the first byte of an answer nothing is sent twice.
The library adds only Host and Content-Length to the headers it is given, so it never changes the scope of a
request. Standard library only.
"""
import os
import socket
import sys
import threading
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import req_cache_key  # noqa: E402

READ = 1 << 16


class IncompleteAnswer(ConnectionError):
    """The connection ended after the first byte of an answer and before its end."""


class _NoAnswer(Exception):
    """The peer could not be reached, or the connection ended before any byte of an answer."""


class Response:
    """A whole answer."""

    def __init__(self, status, headers, body, cache):
        self.status = status
        self.headers = headers
        self.body = body
        self.cache = cache

    def header(self, name, default=None):
        name = name.lower()
        for key, value in self.headers:
            if key.lower() == name:
                return value
        return default


class _Wire:
    """One connection, with the bytes that were read ahead."""

    def __init__(self, address, timeout):
        self.address = address
        try:
            self.sock = socket.create_connection(address, timeout=timeout)
        except OSError as error:
            raise _NoAnswer(f'no connection: {type(error).__name__}') from error
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.buf = b''
        self.left = None            # bytes left of a length-framed body or of the current chunk
        self.framing = None         # 'length', 'chunked', 'close' or 'none'
        self.done = True
        self.reusable = True

    def close(self):
        self.reusable = False
        try:
            self.sock.close()
        except OSError:
            pass

    def more(self):
        data = self.sock.recv(READ)
        if not data:
            return False
        self.buf += data
        return True

    def line(self):
        while True:
            end = self.buf.find(b'\r\n')
            if end >= 0:
                line, self.buf = self.buf[:end], self.buf[end + 2:]
                return line
            if not self.more():
                raise IncompleteAnswer('the connection ended inside a line')

    def exchange(self, head, body):
        """Send a request and read the head of its answer: (status, headers)."""
        try:
            if len(body) <= READ:
                self.sock.sendall(head + body)
            else:
                self.sock.sendall(head)
                self.sock.sendall(body)
        except socket.timeout:
            raise
        except OSError as error:
            # the request did not get through, and no byte of an answer was read
            raise _NoAnswer(f'the request could not be sent: {type(error).__name__}') from error
        self.done = False
        while True:
            while b'\r\n\r\n' not in self.buf:
                first = not self.buf
                try:
                    alive = self.more()
                except socket.timeout:
                    raise
                except OSError as error:
                    if first:
                        raise _NoAnswer(f'the connection broke before an answer: {type(error).__name__}') from error
                    raise IncompleteAnswer('the connection broke inside the head of an answer') from error
                if not alive:
                    if first:
                        raise _NoAnswer('the connection ended before an answer')
                    raise IncompleteAnswer('the connection ended inside the head of an answer')
            raw, self.buf = self.buf.split(b'\r\n\r\n', 1)
            lines = raw.decode('latin-1').split('\r\n')
            parts = lines[0].split(' ', 2)
            if len(parts) < 2 or not parts[0].startswith('HTTP/1.') or not parts[1].isdigit():
                self.close()
                raise IncompleteAnswer('the answer is not HTTP/1.1')
            status = int(parts[1])
            headers = []
            for line in lines[1:]:
                name, _, value = line.partition(':')
                headers.append((name, value.strip(' \t')))
            if 100 <= status < 200:
                # an interim response: the answer itself follows. From here on bytes of an answer were read.
                if not self.buf and not self.more():
                    raise IncompleteAnswer('the connection ended after an interim response')
                continue
            break
        lower = {}
        for name, value in headers:
            lower.setdefault(name.lower(), value)
        if 'close' in lower.get('connection', '').lower() or parts[0] == 'HTTP/1.0':
            self.reusable = False
        if status in (204, 304):
            self.framing, self.done = 'none', True
        elif 'chunked' in lower.get('transfer-encoding', '').lower():
            self.framing, self.left = 'chunked', 0
        elif 'content-length' in lower:
            self.framing, self.left = 'length', int(lower['content-length'])
            self.done = self.left == 0
        else:
            self.framing, self.reusable = 'close', False
        return status, headers

    def piece(self):
        """The next bytes of the body; b'' when the body is whole. IncompleteAnswer when it cannot be whole."""
        if self.done:
            return b''
        try:
            if self.framing == 'length':
                if not self.buf and not self.more():
                    raise IncompleteAnswer(f'the connection ended {self.left} bytes before the end of the body')
                data, self.buf = self.buf[:self.left], self.buf[self.left:]
                self.left -= len(data)
                self.done = self.left == 0
                return data
            if self.framing == 'chunked':
                while True:
                    if not self.left:
                        digits = self.line().split(b';', 1)[0].strip()
                        if not digits or digits.strip(b'0123456789abcdefABCDEF'):
                            raise IncompleteAnswer('bad chunk size')
                        self.left = int(digits, 16)
                        if not self.left:
                            while self.line():
                                pass
                            self.done = True
                            return b''
                    if not self.buf and not self.more():
                        raise IncompleteAnswer('the connection ended inside a chunk')
                    data, self.buf = self.buf[:self.left], self.buf[self.left:]
                    self.left -= len(data)
                    if not self.left and self.line():
                        raise IncompleteAnswer('a chunk does not end with a line end')
                    if data:
                        return data
            if self.buf:
                data, self.buf = self.buf, b''
                return data
            data = self.sock.recv(READ)
            if not data:
                self.done = True
            return data
        except IncompleteAnswer:
            self.close()
            raise
        except socket.timeout:
            self.close()
            raise
        except OSError as error:
            self.close()
            raise IncompleteAnswer(f'the connection broke inside the body: {type(error).__name__}') from error


class Stream:
    """An answer whose body is read piece by piece. Iterate it; close() leaves it, also in the middle."""

    def __init__(self, client, wire, status, headers, cache):
        self._client = client
        self._wire = wire
        self.status = status
        self.headers = headers
        self.cache = cache

    def header(self, name, default=None):
        name = name.lower()
        for key, value in self.headers:
            if key.lower() == name:
                return value
        return default

    def __iter__(self):
        return self

    def __next__(self):
        wire = self._wire
        if wire is None:
            raise StopIteration
        try:
            data = wire.piece()
        except BaseException:
            self._wire = None
            raise
        if not data:
            self.close()
            raise StopIteration
        return data

    def read(self):
        """The rest of the body."""
        return b''.join(self)

    def close(self):
        wire, self._wire = self._wire, None
        if wire is not None:
            self._client._give_back(wire)

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()


def _address(url):
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != 'http' or not parts.hostname:
        raise ValueError('the URL is http://HOST:PORT')
    return (parts.hostname, parts.port or 80), parts.netloc.rpartition('@')[2]


def _octets(value):
    if isinstance(value, bytes):
        return value
    try:
        return str(value).encode('latin-1')
    except UnicodeEncodeError:
        return str(value).encode('utf-8')


class Client:
    def __init__(self, proxy_url, upstream_url=None, timeout=60.0):
        self.timeout = timeout
        self._proxy = _address(proxy_url)
        self._upstream = _address(upstream_url) if upstream_url else None
        self._lock = threading.Lock()
        self._idle = None           # the connection to the proxy that is kept between requests

    def key(self, path, body, headers=(), mode='normalized', ignore=None):
        """The key under which the proxy shares this request (the proxy's own function)."""
        return req_cache_key.request_key('POST', path, headers, body, mode, ignore)

    def post(self, path, body, headers=()):
        """POST and read the whole answer."""
        wire, status, answer_headers, cache = self._open(path, body, headers)
        pieces = []
        try:
            while True:
                data = wire.piece()
                if not data:
                    break
                pieces.append(data)
        finally:
            self._give_back(wire)
        return Response(status, answer_headers, b''.join(pieces), cache)

    def post_stream(self, path, body, headers=()):
        """POST and hand out the answer as soon as its head is there; the body comes by iterating."""
        wire, status, answer_headers, cache = self._open(path, body, headers)
        return Stream(self, wire, status, answer_headers, cache)

    def close(self):
        with self._lock:
            wire, self._idle = self._idle, None
        if wire is not None:
            wire.close()

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()

    def _give_back(self, wire):
        """Keep a connection to the proxy for the next request when it is whole and at rest."""
        if wire.done and wire.reusable and not wire.buf and wire.address == self._proxy[0]:
            with self._lock:
                if self._idle is None:
                    self._idle = wire
                    return
        wire.close()

    def _head(self, path, body, headers, host):
        lines = [b'POST ' + _octets(path) + b' HTTP/1.1']
        names = set()
        pairs = []
        for name, value in headers:
            name = _octets(name)
            names.add(name.lower())
            pairs.append(name + b': ' + _octets(value))
        if b'host' not in names:
            lines.append(b'Host: ' + _octets(host))
        lines.extend(pairs)
        if b'content-length' not in names and b'transfer-encoding' not in names:
            lines.append(b'Content-Length: %d' % len(body))
        return b'\r\n'.join(lines) + b'\r\n\r\n'

    def _open(self, path, body, headers):
        """Send the request and read the head of the answer: (connection, status, headers, cache)."""
        headers = list(headers)
        body = bytes(body)
        with self._lock:
            kept, self._idle = self._idle, None
        routes = []
        if kept is not None:
            routes.append((self._proxy, kept, False))
        routes.append((self._proxy, None, False))
        if self._upstream is not None:
            routes.append((self._upstream, None, True))
        failure = None
        for (address, host), wire, direct in routes:
            try:
                if wire is None:
                    wire = _Wire(address, self.timeout)
                status, answer_headers = wire.exchange(self._head(path, body, headers, host), body)
            except _NoAnswer as error:
                # nothing of an answer was read: the next way may be tried
                failure = error
                if wire is not None:
                    wire.close()
                continue
            except BaseException:
                if wire is not None:
                    wire.close()
                raise
            cache = 'direct'
            if not direct:
                cache = None
                for name, value in answer_headers:
                    if name.lower() == 'x-req-cache':
                        cache = value
                        break
            return wire, status, answer_headers, cache
        raise ConnectionError(f'the proxy cannot be reached and no upstream is given: {failure}') from failure
