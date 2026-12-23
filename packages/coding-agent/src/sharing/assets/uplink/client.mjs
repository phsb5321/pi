// client.mjs: the seat's side of the frame protocol of uplink (contract section 3).
//
//     const up = await connect(socketPath);
//     const end = await up.request({ path: '/v1/chat/completions', headers: {...}, body },
//                                  { head(status, lines) {}, event(bytes) {}, body(bytes) {} });
//     // end.end is 'ok', 'cut', 'connect', 'left' or 'bad'; end.note is the note, if any
//     up.leave();              // X: leave the response that is awaited
//     await up.stats();        // S: the counters
//     up.close();
//
// One request at a time per connection (F2). The bytes handed to `event` and `body` are
// views into what the socket delivered: nothing is copied.
import net from 'node:net';

const R = 0x52, X = 0x58, S = 0x53, H = 0x48, E = 0x45, B = 0x42, Z = 0x5a;
const NONE = Buffer.alloc(0);

export function frame(type, payload = NONE) {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = typeof type === 'string' ? type.charCodeAt(0) : type;
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}

const X_FRAME = frame(X);
const S_FRAME = frame(S);

// The payload of an R frame: `METHOD PATH`, header lines, an empty line, the body.
export function requestPayload({ method = 'POST', path, headers, body }) {
  let head = method + ' ' + path + '\n';
  if (Array.isArray(headers)) for (const [name, value] of headers) head += name + ': ' + value + '\n';
  else if (headers) for (const name of Object.keys(headers)) head += name + ': ' + headers[name] + '\n';
  head += '\n';
  const top = Buffer.from(head, 'latin1');
  const rest = body === undefined || body === null ? NONE : (typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
  return Buffer.concat([top, rest], top.length + rest.length);
}

// `path` is the proxy's Unix socket; the form `tcp:PORT` means 127.0.0.1:PORT (see uplink.mjs).
export function connect(path) {
  return new Promise((resolve, reject) => {
    const tcp = /^tcp:(\d{1,5})$/.test(path);
    const socket = tcp ? net.connect({ host: '127.0.0.1', port: Number(path.slice(4)), noDelay: true }) : net.connect(path);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.removeListener('error', reject);
      resolve(new Uplink(socket));
    });
  });
}

export class Uplink {
  constructor(socket) {
    this.socket = socket;
    this.closed = false;
    this.frames = null; // set to a function to see every frame: (letter, payload)
    this._chunks = [];
    this._have = 0;
    this._need = 5;
    this._handlers = null;
    this._done = null;
    this._failed = null;
    this._stats = null;
    this._waiters = [];
    socket.on('data', (chunk) => this._data(chunk));
    socket.on('error', () => {});
    socket.on('close', () => this._end());
  }

  // Send one request; the promise settles with { end, note } when Z has come.
  request(request, handlers = {}) {
    return new Promise((resolve, reject) => {
      if (this._done !== null) throw new Error('uplink: one request at a time on a connection');
      if (this.closed) throw new Error('uplink: the connection is closed');
      this._handlers = handlers;
      this._done = resolve;
      this._failed = reject;
      this.socket.write(frame(R, requestPayload(request)));
    });
  }

  leave() {
    this.socket.write(X_FRAME);
  }

  stats() {
    return new Promise((resolve, reject) => {
      if (this.closed) throw new Error('uplink: the connection is closed');
      this._stats = { resolve, reject };
      this.socket.write(S_FRAME);
    });
  }

  // Bytes as they are, for tests of the protocol.
  send(bytes) {
    this.socket.write(bytes);
  }

  close() {
    this.socket.end();
  }

  // Resolves when the connection has ended, whoever ended it.
  ended() {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => this._waiters.push(resolve));
  }

  _end() {
    this.closed = true;
    const error = new Error('uplink: the connection ended');
    error.code = 'UPLINK_CLOSED';
    if (this._failed !== null) this._failed(error);
    if (this._stats !== null) this._stats.reject(error);
    this._done = this._failed = this._stats = this._handlers = null;
    for (const resolve of this._waiters) resolve();
    this._waiters = [];
  }

  _data(chunk) {
    this._chunks.push(chunk);
    this._have += chunk.length;
    if (this._have < this._need) return;
    const data = this._chunks.length === 1 ? chunk : Buffer.concat(this._chunks, this._have);
    let at = 0;
    for (;;) {
      const left = data.length - at;
      if (left < 5) {
        this._need = 5;
        break;
      }
      const length = data.readUInt32BE(at + 1);
      if (left < 5 + length) {
        this._need = 5 + length;
        break;
      }
      const type = data[at];
      const payload = data.subarray(at + 5, at + 5 + length);
      at += 5 + length;
      this._frame(type, payload);
    }
    if (at < data.length) {
      const rest = at === 0 ? data : data.subarray(at);
      this._chunks = [rest];
      this._have = rest.length;
    } else {
      this._chunks = [];
      this._have = 0;
    }
  }

  _frame(type, payload) {
    if (this.frames !== null) this.frames(String.fromCharCode(type), payload);
    const handlers = this._handlers;
    if (type === E) {
      if (handlers !== null && handlers.event) handlers.event(payload);
    } else if (type === B) {
      if (handlers !== null && handlers.body) handlers.body(payload);
    } else if (type === H) {
      if (handlers !== null && handlers.head) {
        const text = payload.latin1Slice(0, payload.length);
        const at = text.indexOf('\n');
        handlers.head(Number(at < 0 ? text : text.slice(0, at)), at < 0 ? '' : text.slice(at + 1));
      }
    } else if (type === Z) {
      const text = payload.latin1Slice(0, payload.length);
      const at = text.indexOf('\n');
      const done = this._done;
      this._done = this._failed = this._handlers = null;
      if (done !== null) done({ end: at < 0 ? text : text.slice(0, at), note: at < 0 ? '' : text.slice(at + 1) });
    } else if (type === S) {
      const waiting = this._stats;
      this._stats = null;
      if (waiting !== null) waiting.resolve(JSON.parse(payload.toString('utf8')));
    } else {
      this.socket.destroy(); // not a frame of the proxy
    }
  }
}
