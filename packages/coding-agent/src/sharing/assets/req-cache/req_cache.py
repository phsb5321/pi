#!/usr/bin/env python3
"""req-cache: one answer for identical requests, many clients (CONTRACT.md).

  python3 req_cache.py --upstream http://HOST:PORT [--listen 127.0.0.1] [--port 0] [--ready-file PATH] [--ttl S]
      [--key-mode normalized|exact] [--coalesce all|deterministic|none] [--ignore-header NAME]...
      [--max-body-bytes N] [--max-store-bytes N] [--exit-on-stdin-eof]

A local HTTP/1.1 proxy in front of one upstream. Requests with the same key share one upstream call while it
runs; the finished answer of a deterministic request is served again until the TTL, a request's Cache-Control
or a new generation says otherwise. One process, one event loop, no thread and no child process. An answer is
held once (class Answer), whatever the number of readers: each reader only has a position in it. Nothing is
capped, queued or refused. Standard library only.
"""
import argparse
import asyncio
import collections
import json
import os
import resource
import select
import socket
import struct
import sys
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import req_cache_key  # noqa: E402

HOP_BY_HOP = frozenset((b'connection', b'keep-alive', b'proxy-connection', b'transfer-encoding', b'te', b'trailer',
                        b'upgrade', b'expect'))
BODY_METHODS = frozenset((b'POST', b'PUT', b'PATCH'))
ADMIN = b'/_req_cache'
HEAD_LIMIT = 1 << 20            # longest request or response head, as in the mock upstream
READ = 1 << 16                  # bytes asked from a socket at a time
BLOCK = 1 << 16                 # an answer is held in blocks of about this size
SMALL = 1 << 16                 # an answer up to this size leaves in one write with its head
STATS = ('requests', 'miss', 'shared', 'hit', 'pass', 'upstream_calls', 'upstream_errors', 'stored_answers',
         'stored_bytes', 'client_connections', 'client_connections_open', 'upstream_connections',
         'upstream_connections_open', 'calls_running', 'generation')


class BadRequest(Exception):
    """The client's request cannot be read as HTTP/1.1."""


class Failed(Exception):
    """The upstream gave no full response head."""


class Stale(Exception):
    """A connection ended before any byte of a response."""


class Protocol(asyncio.StreamReaderProtocol):
    """Stream protocol that tells its owner at once when the peer ends the connection, and counts the bytes."""

    def __init__(self, reader, loop, connected=None):
        super().__init__(reader, connected, loop=loop)
        self.on_end = None
        self.on_lost = None
        self.received = 0

    def data_received(self, data):
        self.received += len(data)
        super().data_received(data)

    def eof_received(self):
        keep = super().eof_received()
        if self.on_end is not None:
            self.on_end()
        return keep

    def connection_lost(self, exc):
        super().connection_lost(exc)
        on_lost, self.on_lost, self.on_end = self.on_lost, None, None
        if on_lost is not None:
            on_lost()


class Client:
    """One client connection."""
    __slots__ = ('reader', 'writer', 'gone', 'waiter')

    def __init__(self, reader):
        self.reader = reader
        self.writer = None
        self.gone = False
        self.waiter = None

    def ended(self):
        """The client closed its side or the connection is lost: it has left."""
        self.gone = True
        waiter = self.waiter
        if waiter is not None and not waiter.done():
            waiter.set_result(None)
        if self.writer is not None:
            self.writer.transport.abort()


class Upstream:
    """One connection to the upstream."""
    __slots__ = ('reader', 'writer', 'protocol', 'transport', 'ended', 'idle')

    def __init__(self, reader, protocol):
        self.reader = reader
        self.protocol = protocol
        self.writer = None
        self.transport = None
        self.ended = False
        self.idle = False


class Request:
    __slots__ = ('method', 'target', 'http10', 'headers', 'body', 'close', 'length', 'chunked', 'expect',
                 'cache_control')


class Answer:
    """The answer of one upstream call: status and headers once, the body once. Readers keep a position.

    The body is a list of sealed blocks (immutable bytes) and a tail that still grows. A reader hands sealed
    blocks to its socket without a copy and copies only the few new bytes of the tail."""
    __slots__ = ('head', 'status', 'nobody', 'head_ready', 'blocks', 'tail', 'size', 'done', 'complete', 'error',
                 'waiters', 'stored_at')

    def __init__(self):
        self.head = b''
        self.status = 0
        self.nobody = False
        self.head_ready = False
        self.blocks = []
        self.tail = bytearray()
        self.size = 0
        self.done = False
        self.complete = False
        self.error = ''
        self.waiters = []
        self.stored_at = 0.0

    def feed(self, data):
        size = len(data)
        if not size:
            return
        self.size += size
        tail = self.tail
        if not tail and size >= BLOCK // 4:
            self.blocks.append(data)
            return
        tail += data
        if len(tail) >= BLOCK:
            self.blocks.append(bytes(tail))
            self.tail = bytearray()

    def finish(self, complete, error=''):
        if self.done:
            return
        if self.tail:
            self.blocks.append(bytes(self.tail))
            self.tail = bytearray()
        self.done = True
        self.complete = complete
        self.error = error

    def wake(self):
        waiters = self.waiters
        if waiters:
            self.waiters = []
            for waiter in waiters:
                if not waiter.done():
                    waiter.set_result(None)


class Call:
    """One upstream call."""
    __slots__ = ('key', 'joinable', 'storable', 'generation', 'answer', 'readers', 'task', 'given_up')

    def __init__(self, key, joinable, storable, generation):
        self.key = key
        self.joinable = joinable
        self.storable = storable
        self.generation = generation
        self.answer = Answer()
        self.readers = 0
        self.task = None
        self.given_up = False


class Dechunker:
    """Decoder of the chunked transfer coding that takes the bytes as they come."""
    __slots__ = ('rest', 'need', 'state', 'done')

    def __init__(self):
        self.rest = b''
        self.need = 0
        self.state = 0          # 0 size line, 1 data, 2 line end after data, 3 trailer lines
        self.done = False

    def feed(self, data):
        """The body bytes in `data`, as a list of pieces. ValueError when the coding is broken."""
        out = []
        if self.rest:
            data = self.rest + data
        pos, end = 0, len(data)
        while pos < end and not self.done:
            state = self.state
            if state == 1:
                take = min(self.need, end - pos)
                out.append(data[pos:pos + take] if take != end or pos else data)
                pos += take
                self.need -= take
                if not self.need:
                    self.state = 2
            elif state == 2:
                if end - pos < 2:
                    break
                if data[pos:pos + 2] != b'\r\n':
                    raise ValueError('a chunk does not end with a line end')
                pos += 2
                self.state = 0
            else:
                line_end = data.find(b'\r\n', pos)
                if line_end < 0:
                    if end - pos > HEAD_LIMIT:
                        raise ValueError('a line of the chunked coding is too long')
                    break
                if state == 0:
                    digits = data[pos:line_end].split(b';', 1)[0].strip(b' \t')
                    if not digits or digits.strip(b'0123456789abcdefABCDEF'):
                        raise ValueError('bad chunk size')
                    self.need = int(digits, 16)
                    self.state = 1 if self.need else 3
                elif line_end == pos:
                    self.done = True
                pos = line_end + 2
        self.rest = data[pos:] if pos < end else b''
        return out


def split_head(raw):
    """(first line, [(name, value)]) of a head without its final empty line; values without outer blanks."""
    lines = raw.split(b'\r\n')
    headers = []
    for line in lines[1:]:
        if line[:1] in (b' ', b'\t') and headers:
            name, value = headers[-1]
            headers[-1] = (name, value + b' ' + line.strip(b' \t'))
            continue
        name, colon, value = line.partition(b':')
        if not colon or not name or b' ' in name or b'\t' in name:
            raise ValueError('bad header line')
        headers.append((name, value.strip(b' \t')))
    return lines[0], headers


def cache_control(values):
    """(no-store, no-cache, max-age or None) of the Cache-Control values of a request. A max-age that cannot
    be read counts as 0: it then asks for a fresh answer."""
    no_store = no_cache = False
    max_age = None
    for value in values:
        for part in value.split(b','):
            name, equals, number = part.strip(b' \t').partition(b'=')
            name = name.strip(b' \t').lower()
            if name == b'no-store':
                no_store = True
            elif name == b'no-cache':
                no_cache = True
            elif name == b'max-age':
                number = number.strip(b' \t"')
                try:
                    age = float(number) if equals and number.replace(b'.', b'', 1).isdigit() else 0.0
                except ValueError:
                    age = 0.0
                max_age = age if max_age is None else min(max_age, age)
    return no_store, no_cache, max_age


class Proxy:
    def __init__(self, args):
        self.args = args
        url = urllib.parse.urlsplit(args.upstream)
        if url.scheme != 'http' or not url.hostname or url.path not in ('', '/') or url.query:
            raise SystemExit('req_cache: --upstream is http://HOST:PORT')
        self.up_host = url.hostname
        self.up_port = url.port or 80
        self.up_name = url.netloc.rpartition('@')[2].encode('latin-1')
        self.addresses = self.resolve()
        self.ttl = max(0.0, args.ttl)
        self.key_mode = args.key_mode
        self.coalesce = args.coalesce
        self.ignore = tuple(req_cache_key.DEFAULT_IGNORE) + tuple(name.strip().lower() for name in args.ignore_header)
        self.max_body = max(0, args.max_body_bytes)
        self.max_store = max(0, args.max_store_bytes)
        self.loop = None
        self.stopping = None
        self.clients = set()
        self.upstreams = set()
        self.idle = []                              # upstream connections that wait for a call
        self.running = {}                           # key -> Call, the calls a request may join
        self.store = collections.OrderedDict()      # key -> Answer, oldest first
        self.stored_bytes = 0
        self.generation = 1
        self.poller = select.poll()
        self.n = dict.fromkeys(('requests', 'miss', 'shared', 'hit', 'pass', 'upstream_calls', 'upstream_errors',
                                'client_connections', 'upstream_connections', 'calls_running'), 0)

    def resolve(self):
        try:
            found = socket.getaddrinfo(self.up_host, self.up_port, type=socket.SOCK_STREAM)
        except OSError:
            return []
        addresses = []
        for _family, _type, _proto, _name, address in found:
            if address[:2] not in addresses:
                addresses.append(address[:2])
        return addresses

    # ---------------------------------------------------------------- start and end

    async def serve(self):
        self.loop = loop = asyncio.get_running_loop()
        loop.set_exception_handler(self.on_exception)
        self.stopping = asyncio.Event()
        server = await loop.create_server(self.client_factory, self.args.listen, self.args.port, backlog=4096)
        host, port = server.sockets[0].getsockname()[:2]
        if self.args.ready_file:
            part = f'{self.args.ready_file}.{os.getpid()}.part'
            with open(part, 'w', encoding='utf-8') as handle:
                handle.write(json.dumps({'host': host, 'port': port, 'pid': os.getpid()}) + '\n')
            os.replace(part, self.args.ready_file)
        if self.args.exit_on_stdin_eof:
            self.watch_stdin()
        await self.stopping.wait()
        server.close()
        loop.call_later(3.0, os._exit, 0)           # whatever is still open then goes with the process
        for client in list(self.clients):
            client.writer.transport.abort()
        for upstream in list(self.upstreams):
            upstream.transport.abort()

    def watch_stdin(self):
        try:
            fd = sys.stdin.fileno()
        except (AttributeError, OSError, ValueError):
            self.stopping.set()
            return

        def readable():
            try:
                data = os.read(fd, READ)
            except (BlockingIOError, InterruptedError):
                return
            except OSError:
                data = b''
            if not data:
                self.loop.remove_reader(fd)
                self.stopping.set()

        try:
            self.loop.add_reader(fd, readable)
        except (OSError, ValueError):
            # a plain file or the null device cannot be watched: read it to its end now
            try:
                while os.read(fd, READ):
                    pass
            except OSError:
                pass
            self.stopping.set()

    def on_exception(self, loop, context):
        error = context.get('exception')
        sys.stderr.write(f'req_cache: {context.get("message", "error")}: {type(error).__name__}\n')

    # ---------------------------------------------------------------- clients

    def client_factory(self):
        reader = asyncio.StreamReader(limit=HEAD_LIMIT, loop=self.loop)
        client = Client(reader)
        protocol = Protocol(reader, self.loop, lambda _reader, writer: self.serve_client(client, writer))
        protocol.on_end = protocol.on_lost = client.ended
        return protocol

    async def serve_client(self, client, writer):
        client.writer = writer
        self.clients.add(client)
        self.n['client_connections'] += 1
        try:
            while not client.gone and await self.serve_request(client):
                pass
        except (ConnectionError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, OSError):
            pass
        except BadRequest as error:
            await self.refuse(client, 400, str(error))
        finally:
            self.clients.discard(client)
            writer.close()

    async def refuse(self, client, status, message):
        if client.gone:
            return
        body = json.dumps({'error': {'type': 'req_cache_request', 'message': message}}, separators=(',', ':')).encode()
        try:
            client.writer.write(b'HTTP/1.1 %d Bad Request\r\ncontent-type: application/json\r\ncontent-length: %d\r\n'
                                b'connection: close\r\n\r\n%b' % (status, len(body), body))
            await client.writer.drain()
        except (ConnectionError, OSError):
            pass

    async def read_request(self, client):
        """The next request of a connection, its body not yet read. None when the client is done."""
        reader = client.reader
        while True:
            try:
                raw = await reader.readuntil(b'\r\n\r\n')
            except asyncio.IncompleteReadError:
                return None
            except asyncio.LimitOverrunError:
                raise BadRequest('the request head is too long') from None
            raw = raw[:-4].lstrip(b'\r\n')
            if raw:
                break
        try:
            first, headers = split_head(raw)
        except ValueError:
            raise BadRequest('bad header line') from None
        parts = first.split(b' ')
        if len(parts) != 3 or not parts[2].startswith(b'HTTP/1.') or not parts[0] or not parts[1]:
            raise BadRequest('bad request line')
        request = Request()
        request.method, request.target = parts[0], parts[1]
        request.http10 = parts[2] == b'HTTP/1.0'
        request.headers = headers
        request.body = b''
        request.close = request.http10
        request.length = None
        request.chunked = False
        request.expect = False
        request.cache_control = []
        for name, value in headers:
            name = name.lower()
            if name == b'content-length':
                if not value.isdigit() or (request.length is not None and request.length != int(value)):
                    raise BadRequest('bad Content-Length')
                request.length = int(value)
            elif name == b'transfer-encoding':
                if b'chunked' not in value.lower():
                    raise BadRequest('a transfer coding that is not chunked')
                request.chunked = True
            elif name == b'connection':
                tokens = value.lower()
                if b'close' in tokens:
                    request.close = True
                elif b'keep-alive' in tokens:
                    request.close = False
            elif name == b'expect':
                request.expect = b'100-continue' in value.lower()
            elif name == b'cache-control':
                request.cache_control.append(value)
        return request

    async def read_chunked(self, reader, limit):
        """The whole chunked body when it has at most `limit` bytes; otherwise (pieces so far, size of the chunk
        that did not fit) for the caller to go on from there."""
        pieces = []
        total = 0
        while True:
            size = await self.chunk_size(reader)
            if not size:
                return b''.join(pieces), None
            if total + size > limit:
                return pieces, size
            pieces.append(await reader.readexactly(size))
            total += size
            if await reader.readexactly(2) != b'\r\n':
                raise BadRequest('bad chunk')

    async def chunk_size(self, reader):
        """The size of the next chunk; 0 after the last chunk and its trailer lines."""
        try:
            line = await reader.readuntil(b'\r\n')
        except asyncio.LimitOverrunError:
            raise BadRequest('bad chunk') from None
        digits = line.split(b';', 1)[0].strip(b' \t\r\n')
        if not digits or digits.strip(b'0123456789abcdefABCDEF'):
            raise BadRequest('bad chunk')
        size = int(digits, 16)
        if not size:
            try:
                while await reader.readuntil(b'\r\n') != b'\r\n':
                    pass
            except asyncio.LimitOverrunError:
                raise BadRequest('bad chunk') from None
        return size

    async def serve_request(self, client):
        """Read one request and answer it. True when the connection can take another request."""
        request = await self.read_request(client)
        if request is None:
            return False
        reader, writer = client.reader, client.writer
        if request.expect and not request.http10:
            writer.write(b'HTTP/1.1 100 Continue\r\n\r\n')
        path = request.target.partition(b'?')[0]
        admin = path == ADMIN or path.startswith(ADMIN + b'/')
        limit = self.max_body
        source = None
        if request.chunked:
            body, size = await self.read_chunked(reader, sys.maxsize if admin else limit)
            if size is None:
                request.body = body
            else:
                source = self.rest_of_chunked(reader, body, size)
        elif request.length:
            if request.length <= limit or admin:
                request.body = await reader.readexactly(request.length)
            else:
                source = self.rest_of_length(reader, request.length)
        if admin:
            return await self.serve_admin(client, request, path)
        self.n['requests'] += 1
        if source is not None:
            head = self.upstream_head(request, False, None if request.chunked else request.length)
            call = self.start_call(None, False, False, head, None, source, request.method == b'HEAD')
            mark = b'pass'
            request.close = True
        elif request.method != b'POST':
            head = self.upstream_head(request, False, len(request.body))
            call = self.start_call(None, False, False, head, request.body, None, request.method == b'HEAD')
            mark = b'pass'
        else:
            no_store, no_cache, max_age = cache_control(request.cache_control)
            if no_store:
                head = self.upstream_head(request, True, len(request.body))
                call = self.start_call(None, False, False, head, request.body, None, False)
                mark = b'pass'
            else:
                body = request.body
                key = req_cache_key.request_key(request.method, request.target, request.headers, body,
                                                self.key_mode, self.ignore)
                answer = None if no_cache else self.lookup(key, max_age)
                if answer is not None:
                    self.n['hit'] += 1
                    request.body = None
                    del body
                    return await self.send_answer(client, request, answer, b'hit')
                call = self.running.get(key)
                if call is not None:
                    mark = b'shared'
                else:
                    deterministic = req_cache_key.is_deterministic(body)
                    joinable = self.coalesce == 'all' or (self.coalesce == 'deterministic' and deterministic)
                    head = self.upstream_head(request, True, len(body))
                    call = self.start_call(key, joinable, deterministic and self.ttl > 0, head, body, None, False)
                    mark = b'miss'
                del body
        request.body = None
        self.n[mark.decode()] += 1
        call.readers += 1
        try:
            return await self.send_answer(client, request, call.answer, mark)
        finally:
            call.readers -= 1
            if not call.readers and not call.answer.done and not call.storable:
                self.give_up(call)

    async def rest_of_length(self, reader, length):
        """The pieces of a body that is passed through with its Content-Length."""
        while length:
            piece = await reader.read(min(length, READ))
            if not piece:
                raise asyncio.IncompleteReadError(b'', length)
            length -= len(piece)
            yield piece

    async def rest_of_chunked(self, reader, pieces, size):
        """The pieces of a chunked body that is passed through, chunked again. `pieces` were read before the
        limit was passed, `size` is the chunk that comes next."""
        for piece in pieces:
            yield b'%x\r\n%b\r\n' % (len(piece), piece)
        del pieces
        while size:
            yield b'%x\r\n' % size
            while size:
                piece = await reader.read(min(size, READ))
                if not piece:
                    raise asyncio.IncompleteReadError(b'', size)
                size -= len(piece)
                yield piece
            if await reader.readexactly(2) != b'\r\n':
                raise BadRequest('bad chunk')
            yield b'\r\n'
            size = await self.chunk_size(reader)
        yield b'0\r\n\r\n'

    # ---------------------------------------------------------------- admin

    async def serve_admin(self, client, request, path):
        if request.method == b'GET' and path == ADMIN + b'/stats':
            self.purge()
            numbers = dict(self.n)
            numbers.update(stored_answers=len(self.store), stored_bytes=self.stored_bytes,
                           client_connections_open=len(self.clients), upstream_connections_open=len(self.upstreams),
                           generation=self.generation)
            status, answer = 200, {name: numbers[name] for name in STATS}
        elif request.method == b'POST' and path == ADMIN + b'/invalidate':
            self.generation += 1
            self.store.clear()
            self.stored_bytes = 0
            status, answer = 200, {'generation': self.generation}
        else:
            status, answer = 404, {'error': {'type': 'req_cache_admin', 'message': 'no such admin target'}}
        body = json.dumps(answer).encode()
        if request.method == b'HEAD':
            body = b''
        client.writer.write(b'HTTP/1.1 %d %b\r\ncontent-type: application/json\r\ncontent-length: %d\r\n%b\r\n%b'
                            % (status, b'OK' if status == 200 else b'Not Found', len(body),
                               b'connection: close\r\n' if request.close else b'', body))
        await client.writer.drain()
        return not request.close

    # ---------------------------------------------------------------- the store

    def purge(self):
        """Forget the stored answers that are older than the TTL. They are the oldest ones."""
        store = self.store
        limit = self.loop.time() - self.ttl
        while store:
            key = next(iter(store))
            if store[key].stored_at >= limit:
                break
            self.stored_bytes -= store.pop(key).size

    def lookup(self, key, max_age):
        answer = self.store.get(key)
        if answer is None:
            return None
        age = self.loop.time() - answer.stored_at
        if age > self.ttl:
            self.purge()
            return None
        if max_age is not None and age > max_age:
            return None
        return answer

    def keep(self, call):
        """Store the answer of a call that ended, when the contract allows it."""
        answer = call.answer
        if not (call.storable and answer.status == 200 and answer.complete and call.generation == self.generation
                and answer.size <= self.max_store):
            return
        store = self.store
        old = store.pop(call.key, None)
        if old is not None:
            self.stored_bytes -= old.size
        self.purge()
        while store and self.stored_bytes + answer.size > self.max_store:
            self.stored_bytes -= store.popitem(last=False)[1].size
        answer.stored_at = self.loop.time()
        store[call.key] = answer
        self.stored_bytes += answer.size

    # ---------------------------------------------------------------- answers to clients

    async def wait(self, client, answer):
        """Until the answer has something new or the client has left."""
        waiter = self.loop.create_future()
        client.waiter = waiter
        answer.waiters.append(waiter)
        try:
            await waiter
        finally:
            client.waiter = None

    async def send_answer(self, client, request, answer, mark):
        """Send an answer to one reader, from its first byte, as far as it exists and then as it grows.
        True when the connection can take another request."""
        writer = client.writer
        while not answer.head_ready:
            if answer.done:
                return await self.send_failure(client, request, answer, mark)
            await self.wait(client, answer)
            if client.gone:
                return False
        close = request.close
        marked = b'%bx-req-cache: %b\r\n' % (answer.head, mark)
        ending = b'connection: close\r\n\r\n' if close else b'\r\n'
        if answer.nobody:
            writer.write(marked + ending)
            await writer.drain()
            return not close
        blocks = answer.blocks
        if answer.done and answer.complete:
            head = b'%bcontent-length: %d\r\n%b' % (marked, answer.size, ending)
            if answer.size <= SMALL:
                writer.write(b''.join((head, *blocks)))
                await writer.drain()
                return not close
            writer.write(head)
            for block in blocks:
                writer.write(block)
                await writer.drain()
                if client.gone:
                    return False
            return not close
        chunked = not request.http10
        if chunked:
            writer.write(marked + b'transfer-encoding: chunked\r\n' + ending)
        else:
            close = True
            writer.write(marked + b'connection: close\r\n\r\n')
        position = index = base = 0
        while True:
            piece = None
            while index < len(blocks):
                block = blocks[index]
                offset = position - base
                if offset < len(block):
                    piece = memoryview(block)[offset:] if offset else block
                    break
                base += len(block)
                index += 1
            else:
                offset = position - base
                tail = answer.tail
                if offset < len(tail):
                    piece = tail[offset:]           # a copy: the tail goes on growing
            if piece is None:
                if answer.done:
                    break
                await self.wait(client, answer)
                if client.gone:
                    return False
                continue
            size = len(piece)
            position += size
            if not chunked:
                writer.write(piece)
            elif size < 4096:
                writer.write(b'%x\r\n%b\r\n' % (size, piece))
            else:
                writer.writelines((b'%x\r\n' % size, piece, b'\r\n'))
            await writer.drain()
            if client.gone:
                return False
        if not answer.complete:
            # the upstream ended in the middle: no last chunk, so the client sees that the body is not whole
            if not chunked:
                sock = writer.get_extra_info('socket')
                if sock is not None:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
            writer.close()
            return False
        if chunked:
            writer.write(b'0\r\n\r\n')
            await writer.drain()
        return not close

    async def send_failure(self, client, request, answer, mark):
        body = json.dumps({'error': {'type': 'req_cache_upstream', 'message': answer.error or 'the upstream failed'}},
                          separators=(',', ':')).encode()
        client.writer.write(b'HTTP/1.1 502 Bad Gateway\r\ncontent-type: application/json\r\nx-req-cache: %b\r\n'
                            b'content-length: %d\r\n%b\r\n%b'
                            % (mark, len(body), b'connection: close\r\n' if request.close else b'', body))
        await client.writer.drain()
        return not request.close

    # ---------------------------------------------------------------- upstream

    def upstream_head(self, request, identity, length):
        """The head that the upstream gets: the request's own headers in their order, without the hop-by-hop
        ones, with the upstream's host and a right content-length (None: the body goes chunked)."""
        lines = [b'%b %b HTTP/1.1\r\n' % (request.method, request.target)]
        host = coding = sized = False
        for name, value in request.headers:
            lower = name.lower()
            if lower in HOP_BY_HOP:
                continue
            if lower == b'host':
                if host:
                    continue
                host, value = True, self.up_name
            elif lower == b'accept-encoding' and identity:
                if coding:
                    continue
                coding, value = True, b'identity'
            elif lower == b'content-length':
                if sized or length is None:
                    continue
                sized, value = True, b'%d' % length
            lines.append(b'%b: %b\r\n' % (name, value))
        if not host:
            lines.insert(1, b'host: %b\r\n' % self.up_name)
        if identity and not coding:
            lines.append(b'accept-encoding: identity\r\n')
        if length is None:
            lines.append(b'transfer-encoding: chunked\r\n')
        elif not sized and (length or request.method in BODY_METHODS):
            lines.append(b'content-length: %d\r\n' % length)
        lines.append(b'\r\n')
        return b''.join(lines)

    def start_call(self, key, joinable, storable, head, body, source, no_body):
        call = Call(key, joinable, storable, self.generation)
        self.n['upstream_calls'] += 1
        self.n['calls_running'] += 1
        if joinable:
            self.running[key] = call
        call.task = self.loop.create_task(self.run_call(call, head, body, source, no_body))
        return call

    def give_up(self, call):
        """Nobody waits for this call and its answer cannot be stored: close its upstream connection."""
        call.given_up = True
        if self.running.get(call.key) is call:
            del self.running[call.key]
        call.task.cancel()

    async def connect(self):
        if not self.addresses:
            found = await self.loop.getaddrinfo(self.up_host, self.up_port, type=socket.SOCK_STREAM)
            self.addresses = [item[4][:2] for item in found]
        error = None
        for address in list(self.addresses):
            reader = asyncio.StreamReader(limit=HEAD_LIMIT, loop=self.loop)
            protocol = Protocol(reader, self.loop)
            upstream = Upstream(reader, protocol)
            try:
                transport, _ = await self.loop.create_connection(lambda: protocol, address[0], address[1])
            except OSError as failure:
                error = failure
                continue
            if address != self.addresses[0]:
                self.addresses.remove(address)
                self.addresses.insert(0, address)
            upstream.transport = transport
            upstream.writer = asyncio.StreamWriter(transport, protocol, reader, self.loop)
            protocol.on_end = lambda: self.upstream_ended(upstream)
            protocol.on_lost = lambda: self.upstream_lost(upstream)
            self.upstreams.add(upstream)
            self.n['upstream_connections'] += 1
            return upstream
        raise error or OSError('no address')

    def upstream_ended(self, upstream):
        upstream.ended = True
        if upstream.idle:
            self.drop(upstream)

    def upstream_lost(self, upstream):
        upstream.ended = True
        self.upstreams.discard(upstream)
        if upstream.idle:
            upstream.idle = False
            try:
                self.idle.remove(upstream)
            except ValueError:
                pass

    def drop(self, upstream):
        if upstream.idle:
            upstream.idle = False
            try:
                self.idle.remove(upstream)
            except ValueError:
                pass
        upstream.ended = True
        upstream.transport.abort()

    def unread(self, upstream):
        """True when the socket of an idle connection has something to read: its end, or bytes nobody asked for."""
        fd = upstream.transport.get_extra_info('socket').fileno()
        try:
            self.poller.register(fd, select.POLLIN)
            try:
                return bool(self.poller.poll(0))
            finally:
                self.poller.unregister(fd)
        except (OSError, ValueError):
            return True

    async def acquire(self, fresh):
        """(connection, reused): an idle connection to the upstream, or a new one. Nothing waits for one."""
        if not fresh:
            while self.idle:
                upstream = self.idle.pop()
                upstream.idle = False
                if upstream.ended or upstream.transport.is_closing() or self.unread(upstream):
                    self.drop(upstream)
                    continue
                return upstream, True
        return await self.connect(), False

    async def send_body(self, upstream, source):
        """Pass a long request body on to the upstream as it comes from the client."""
        writer = upstream.writer
        try:
            async for piece in source:
                writer.write(piece)
                await writer.drain()
        except (ConnectionError, OSError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, BadRequest):
            upstream.transport.abort()              # not the whole body: the upstream must not take it for whole
            return False
        return True

    async def read_head(self, upstream, reused):
        """(status, reason, HTTP/1.0?, headers) of the upstream's response, 1xx responses skipped."""
        reader, protocol = upstream.reader, upstream.protocol
        while True:
            try:
                raw = await reader.readuntil(b'\r\n\r\n')
            except asyncio.LimitOverrunError:
                raise Failed('the response head of the upstream is too long') from None
            except (asyncio.IncompleteReadError, ConnectionError, OSError):
                if reused and not protocol.received:
                    raise Stale() from None
                raise Failed('the upstream ended before a full response head') from None
            try:
                first, headers = split_head(raw[:-4])
                version, _, rest = first.partition(b' ')
                code, _, reason = rest.partition(b' ')
                if not version.startswith(b'HTTP/1.') or len(code) != 3 or not code.isdigit():
                    raise ValueError('bad status line')
            except ValueError:
                raise Failed('the upstream sent no HTTP/1.1 response head') from None
            status = int(code)
            if 100 <= status < 200:
                continue
            return status, reason, version == b'HTTP/1.0', headers

    async def run_call(self, call, head, body, source, no_body):
        """One upstream call: send the request, read the answer into call.answer, wake the readers as it grows."""
        answer = call.answer
        upstream = None
        sender = None
        reusable = False
        try:
            retried = False
            while True:
                try:
                    upstream, reused = await self.acquire(retried or source is not None)
                except OSError as failure:
                    raise Failed(f'the upstream cannot be reached: {type(failure).__name__}') from None
                upstream.protocol.received = 0
                if body:
                    upstream.writer.writelines((head, body))
                else:
                    upstream.writer.write(head)
                if source is not None:
                    sender = self.loop.create_task(self.send_body(upstream, source))
                try:
                    status, reason, old, headers = await self.read_head(upstream, reused)
                except Stale:
                    # an idle connection that the upstream had closed: the request did not arrive, send it anew
                    if retried:
                        raise Failed('the upstream ended before a full response head') from None
                    retried = True
                    self.drop(upstream)
                    upstream = None
                    continue
                break
            head = body = None
            length = None
            chunked = False
            close = old
            answer.nobody = no_body or status in (204, 304)
            lines = [b'HTTP/1.1 %d %b\r\n' % (status, reason)]
            for name, value in headers:
                lower = name.lower()
                if lower == b'content-length':
                    if not value.isdigit() or (length is not None and length != int(value)):
                        raise Failed('the upstream sent a bad Content-Length')
                    if length is None and answer.nobody:
                        lines.append(b'%b: %b\r\n' % (name, value))
                    length = int(value)
                    continue
                if lower in HOP_BY_HOP:
                    if lower == b'transfer-encoding':
                        chunked = chunked or b'chunked' in value.lower()
                    elif lower == b'connection':
                        tokens = value.lower()
                        close = b'close' in tokens or (close and b'keep-alive' not in tokens)
                    continue
                lines.append(b'%b: %b\r\n' % (name, value))
            answer.head = b''.join(lines)
            answer.status = status
            answer.head_ready = True
            answer.wake()
            reader = upstream.reader
            complete = True
            framed = True
            try:
                if answer.nobody:
                    pass
                elif chunked:
                    decoder = Dechunker()
                    while not decoder.done:
                        data = await reader.read(READ)
                        if not data:
                            complete = False
                            break
                        pieces = decoder.feed(data)
                        if pieces:
                            answer.feed(pieces[0] if len(pieces) == 1 else b''.join(pieces))
                            answer.wake()
                    framed = not decoder.rest
                elif length is not None:
                    while length:
                        data = await reader.read(min(length, READ))
                        if not data:
                            complete = False
                            break
                        length -= len(data)
                        answer.feed(data)
                        answer.wake()
                else:
                    framed = False                  # the body ends when the upstream closes
                    while True:
                        data = await reader.read(READ)
                        if not data:
                            break
                        answer.feed(data)
                        answer.wake()
            except (ConnectionError, OSError, ValueError):
                complete = False
            if complete:
                answer.finish(True)
                self.keep(call)
                reusable = framed and not close and not upstream.ended and (sender is None or sender.done())
            else:
                self.n['upstream_errors'] += 1
                answer.finish(False, 'the upstream ended in the middle of the body')
        except Failed as failure:
            self.n['upstream_errors'] += 1
            answer.finish(False, str(failure))
        except asyncio.CancelledError:
            answer.finish(False, 'the call was given up')
            raise
        except Exception as failure:                # never leave readers waiting
            self.n['upstream_errors'] += 1
            answer.finish(False, f'the call failed: {type(failure).__name__}')
        finally:
            answer.finish(False, 'the call ended')
            self.n['calls_running'] -= 1
            if self.running.get(call.key) is call:
                del self.running[call.key]
            if sender is not None and not sender.done():
                sender.cancel()
                reusable = False
            if upstream is not None:
                if reusable:
                    upstream.idle = True
                    self.idle.append(upstream)
                else:
                    self.drop(upstream)
            answer.wake()


def main(argv=None):
    parser = argparse.ArgumentParser(description='req-cache: one answer for identical requests, many clients')
    parser.add_argument('--upstream', required=True)
    parser.add_argument('--listen', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=0)
    parser.add_argument('--ready-file')
    parser.add_argument('--ttl', type=float, default=300.0)
    parser.add_argument('--key-mode', choices=req_cache_key.MODES, default='normalized')
    parser.add_argument('--coalesce', choices=('all', 'deterministic', 'none'), default='all')
    parser.add_argument('--ignore-header', action='append', default=[], metavar='NAME')
    parser.add_argument('--max-body-bytes', type=int, default=67108864)
    parser.add_argument('--max-store-bytes', type=int, default=268435456)
    parser.add_argument('--exit-on-stdin-eof', action='store_true')
    args = parser.parse_args(argv)
    try:
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        if hard == resource.RLIM_INFINITY or soft < hard:
            resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
    except (OSError, ValueError):
        pass
    try:
        asyncio.run(Proxy(args).serve())
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
