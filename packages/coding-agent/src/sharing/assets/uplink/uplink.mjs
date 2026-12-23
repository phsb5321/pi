#!/usr/bin/env node
// uplink.mjs: one proxy between many seats and one OpenAI-compatible upstream (contract revision 2).
//
//     node uplink.mjs --socket PATH --upstream URL [--key-ignore NAME,NAME...] [--ca FILE] [--join-bytes N]
//                     [--keep-bytes N]
//
// Seats talk to it over a Unix socket in frames (section 3). The proxy holds the HTTP/2
// session, cuts every streamed answer into events once, keeps the frames of an answer in
// one copy and gives every subscriber the same bytes from a cursor of its own. Requests
// that are the same share one upstream request. Nothing here caps, queues, pauses, evicts
// or ends anything to save memory or processor time, and no process is ever signalled.
//
// Q1: `--socket tcp:PORT` listens on 127.0.0.1:PORT (0: a free port) in place of a Unix
// socket and prints `uplink tcp PORT` after `uplink ready`. It is there for places where a
// Unix socket cannot be made (a sandbox that refuses them); it has no file and so no file
// mode to guard it.
import net from 'node:net';
import http2 from 'node:http2';
import fs from 'node:fs';
import tls from 'node:tls';
import { createHash } from 'node:crypto';

const MAX_FRAME = 64 * 1024 * 1024;
const R = 0x52, X = 0x58, S = 0x53, H = 0x48, E = 0x45, B = 0x42, Z = 0x5a;
const NOT_FORWARDED = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding',
  'upgrade', 'te', 'content-length']);
const NAME = /^[a-z0-9-]+$/;
// HTTP/2 flow control: the proxy always reads the upstream, so the windows are wide. The
// environment variables UPLINK_STREAM_WINDOW and UPLINK_SESSION_WINDOW (bytes, from 65535)
// set other sizes, to measure what the windows are worth.
function windowOf(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= 65535 && value <= 0x7fffffff ? value : fallback;
}
const STREAM_WINDOW = windowOf('UPLINK_STREAM_WINDOW', 1024 * 1024);
const SESSION_WINDOW = windowOf('UPLINK_SESSION_WINDOW', 16 * 1024 * 1024);
const NO_LIMIT = 0xffffffff;
// Payloads from this size on are not copied into a frame: the frame head goes into the copy
// as bytes of its own and the payload stays where the upstream's bytes arrived.
const LARGE = 2048;

function frameHead(type, length) {
  const head = Buffer.allocUnsafe(5);
  head[0] = type;
  head.writeUInt32BE(length, 1);
  return head;
}

function stop(text) {
  process.stderr.write('uplink: ' + text + '\n'
    + 'usage: node uplink.mjs --socket PATH --upstream URL [--key-ignore NAME,NAME...] [--ca FILE] [--join-bytes N]\n'
    + '                       [--keep-bytes N]\n');
  process.exit(2);
}

// ---- the command line

let socketPath = null;
let upstream = null;
let caFile = null;
let joinBytes = 8388608; // J1: the join window
let keepBytes = 0; // K1: the room for kept answers, in body bytes; 0: nothing is kept
const keyIgnore = new Set();
{
  const words = process.argv.slice(2);
  for (let i = 0; i < words.length; i += 2) {
    const value = words[i + 1];
    if (value === undefined) stop('the option ' + words[i] + ' needs a value');
    if (words[i] === '--socket') socketPath = value;
    else if (words[i] === '--upstream') upstream = value;
    else if (words[i] === '--ca') caFile = value;
    else if (words[i] === '--join-bytes') {
      if (!/^[0-9]+$/.test(value)) stop('--join-bytes needs a number of bytes');
      joinBytes = Number(value);
    }
    else if (words[i] === '--keep-bytes') {
      if (!/^[0-9]+$/.test(value)) stop('--keep-bytes needs a number of bytes');
      keepBytes = Number(value);
    }
    else if (words[i] === '--key-ignore') {
      for (const name of value.split(',')) if (name !== '') keyIgnore.add(name.toLowerCase());
    } else stop('unknown option ' + words[i]);
  }
  if (socketPath === null || socketPath === '') stop('--socket is missing');
  if (upstream === null) stop('--upstream is missing');
  let url = null;
  try {
    url = new URL(upstream);
  } catch {
    stop('--upstream is not a URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.host === '' || (url.pathname !== '/' && url.pathname !== '')
    || url.search !== '' || url.username !== '') stop('--upstream must be http://HOST:PORT or https://HOST:PORT');
  upstream = url;
}
const TCP = /^tcp:(\d{1,5})$/.test(socketPath) ? Number(socketPath.slice(4)) : null;
if (TCP !== null && TCP > 65535) stop('--socket tcp:PORT needs a port number');
const AUTHORITY = upstream.host;
const SCHEME = upstream.protocol.slice(0, -1);

// X1: an https:// upstream is HTTP/2 over TLS (ALPN h2). --ca FILE adds the certificates of
// FILE (PEM) to the ones the runtime trusts.
const CONNECT = { settings: { initialWindowSize: STREAM_WINDOW, enablePush: false } };
if (caFile !== null) {
  let pem = '';
  try {
    pem = fs.readFileSync(caFile, 'latin1');
  } catch (err) {
    stop('--ca cannot be read: ' + (err.code || err.message));
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) stop('--ca holds no certificate (PEM)');
  const base = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('default') : tls.rootCertificates;
  CONNECT.ca = [...base, pem];
}

// ---- counters (F6)

const counters = {
  subscribers_open: 0, requests_total: 0, joined_total: 0, upstream_requests_total: 0,
  upstream_streams_open: 0, upstream_sockets_open: 0, upstream_sockets_total: 0,
  upstream_cancelled_total: 0, events_total: 0, responses_held: 0,
  // beside F6: the bytes of the responses that the proxy holds now (frame heads included)
  bytes_held: 0,
  // K5: the answers that are kept now, their body bytes, and the requests answered from them
  kept_answers: 0, kept_bytes: 0, answered_from_kept_total: 0,
};

// ---- frames

function frame(type, payload) {
  const out = Buffer.allocUnsafe(5 + payload.length);
  out[0] = type;
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
}

function endFrame(word, note) {
  return frame(Z, Buffer.from(note ? word + '\n' + note : word, 'latin1'));
}

const Z_OK = endFrame('ok');
const Z_LEFT = endFrame('left');

// ---- one upstream request and its response: the one copy, and who reads it

const inFlight = new Map(); // key -> Flight, while the upstream request is in flight
const kept = new Map(); // key -> Flight: the answers that are kept (section 18), the oldest first
let dirty = []; // flights with frames that no subscriber has been offered yet
let flushPlanned = false;

class Flight {
  constructor(key) {
    this.key = key; // null: shares nothing (C3) and nobody asked to keep its answer
    this.keep = false; // K2: a request with x-uplink-keep waits or waited for this answer
    this.kept = false; // K3: it is a kept answer now
    this.status = 0; // the status of the response head
    this.endedAt = 0; // when the answer ended (milliseconds of the monotonic clock)
    this.request = null; // what goes upstream, until it has gone
    this.stream = null;
    this.session = null;
    this.log = []; // whole frames in order: the one copy of the response
    this.base = 0; // how many pieces at the start of the copy were released (J2); cursors count from the first piece
    this.size = 0; // the bytes of the copy that are held now
    this.body = 0; // the body bytes that have come from the upstream
    this.long = false; // the body is longer than the join window (J2)
    this.subs = new Set(); // connections that wait for this response
    this.takers = 0; // subscribers that have not taken all of it yet
    this.head = false; // the response head has come
    this.events = false; // it is an event stream
    this.over = false; // the response has ended, or the request was cancelled
    this.held = true;
    this.dirty = false;
    // the cut (B2, B3): bytes since the last frame, and where the line stands
    this.parts = [];
    this.partsLength = 0;
    this.lineEmpty = true; // nothing yet in the line that is being read
    this.afterCR = false; // the last byte was a carriage return
    this.crEnds = false; // and that carriage return ended an empty line
    counters.responses_held++;
  }
}

// One more piece of the one copy.
function hold(flight, bytes) {
  flight.log.push(bytes);
  flight.size += bytes.length;
  counters.bytes_held += bytes.length;
}

function append(flight, bytes) {
  hold(flight, bytes);
  touch(flight);
}

// J2: the body is longer than the join window. From now on a request with the same key
// starts a new upstream request, and the start of this answer is released as soon as every
// subscriber has taken it.
function goLong(flight) {
  flight.long = true;
  if (flight.key !== null && inFlight.get(flight.key) === flight) inFlight.delete(flight.key);
}

// J2, J3: release the pieces at the start of a long answer that every subscriber has taken.
// A subscriber that has not taken a piece keeps it and everything after it, whatever its size.
function trim(flight) {
  if (!flight.held || flight.over) return; // an answer that has ended is released whole (W3)
  let least = -1;
  for (const conn of flight.subs) if (least < 0 || conn.taken < least) least = conn.taken;
  const drop = least - flight.base;
  if (drop <= 0) return;
  let bytes = 0;
  for (const piece of flight.log.splice(0, drop)) bytes += piece.length;
  flight.base = least;
  flight.size -= bytes;
  counters.bytes_held -= bytes;
}

// The copy has grown: its subscribers are offered the new frames in this turn of the loop.
function touch(flight) {
  if (!flight.dirty) {
    flight.dirty = true;
    dirty.push(flight);
    if (!flushPlanned) {
      flushPlanned = true;
      // in this same turn of the loop, after everything that has arrived was cut: so frames
      // that become ready together leave in one write per subscriber (B7: no timer)
      setImmediate(flush);
    }
  }
}

function flush() {
  flushPlanned = false;
  const list = dirty;
  dirty = [];
  for (const flight of list) {
    flight.dirty = false;
    for (const conn of flight.subs) pump(conn);
  }
}

// Offer a subscriber what the copy holds beyond its cursor. A connection that cannot take
// more is left alone until it can (W1, W2): its bytes stay in the one copy.
function pump(conn) {
  const flight = conn.flight;
  if (flight === null || conn.blocked) return;
  const log = flight.log;
  const base = flight.base;
  const end = base + log.length;
  let at = conn.cursor;
  if (at >= end) return;
  const socket = conn.socket;
  const complete = flight.over;
  let took = null;
  if (complete) {
    const owed = { flight, done: false };
    conn.owed.add(owed);
    took = () => settle(conn, owed);
  } else if (flight.long) {
    // Q14: taken means that the connection has accepted the bytes; then the start can go (J2)
    took = () => {
      if (conn.flight === flight && end > conn.taken) {
        conn.taken = end;
        trim(flight);
      }
    };
  }
  let room;
  if (end - at === 1) {
    room = took === null ? socket.write(log[at - base]) : socket.write(log[at - base], took);
  } else {
    socket.cork();
    for (; at < end - 1; at++) socket.write(log[at - base]);
    room = took === null ? socket.write(log[at - base]) : socket.write(log[at - base], took);
    socket.uncork();
  }
  conn.cursor = end;
  if (!room) conn.blocked = true;
  if (complete) {
    // the last frame is on its way: the connection is free for its next request
    conn.flight = null;
    flight.subs.delete(conn);
    counters.subscribers_open--;
  }
}

// A subscriber has taken the whole response (its last write is done), or is gone.
function settle(conn, owed) {
  if (owed.done) return;
  owed.done = true;
  conn.owed.delete(owed);
  owed.flight.takers--;
  release(owed.flight);
}

// W3: the copy goes when the response has ended and everyone has taken all of it or left.
function release(flight) {
  if (flight.held && flight.over && flight.takers === 0 && !flight.kept) {
    flight.held = false;
    counters.bytes_held -= flight.size;
    flight.size = 0;
    flight.log = [];
    flight.parts = [];
    flight.partsLength = 0;
    counters.responses_held--;
  }
}

function finish(flight, word, note) {
  if (flight.over) return;
  flight.over = true;
  if (flight.key !== null && inFlight.get(flight.key) === flight) inFlight.delete(flight.key);
  flight.request = null;
  if (flight.partsLength > 0) {
    // B3: a carriage return at the very end is judged now; B4: the rest goes in one B frame
    const whole = flight.events && flight.afterCR && flight.crEnds;
    const rest = flight.parts.length === 1 ? flight.parts[0] : Buffer.concat(flight.parts, flight.partsLength);
    flight.parts = [];
    flight.partsLength = 0;
    if (whole) counters.events_total++;
    append(flight, frame(whole ? E : B, rest));
  }
  append(flight, word === 'ok' ? Z_OK : endFrame(word, note));
  // K3: an answer that ended with `ok` and status 200, to a request that asked for it, is kept.
  // The start of an answer longer than the join window may be released already (J2): then
  // the proxy has no whole copy, and it makes none.
  if (word === 'ok' && flight.keep && flight.status === 200 && flight.base === 0) keepAnswer(flight);
  release(flight);
}

// ---- answers that are kept (section 18)

// K3: the answer stays under its key in the one copy the proxy already has: the frames of
// the Flight. Its size, for the room, is the number of its body bytes.
function keepAnswer(flight) {
  const before = kept.get(flight.key);
  if (before !== undefined) forget(before); // a newer answer to the same request takes its place
  flight.kept = true;
  flight.endedAt = performance.now();
  kept.set(flight.key, flight);
  counters.kept_answers++;
  counters.kept_bytes += flight.body;
  // larger than the room: the oldest are forgotten
  for (const oldest of kept.values()) {
    if (counters.kept_bytes <= keepBytes) break;
    forget(oldest);
  }
}

// Forgetting touches no seat: a seat that still reads this answer has its frames on its
// connection already, and the copy stays until that seat has taken all of it (W3).
function forget(flight) {
  flight.kept = false;
  kept.delete(flight.key);
  counters.kept_answers--;
  counters.kept_bytes -= flight.body;
  release(flight);
}

// L2, L3: the last subscriber has left a request in flight: reset that one stream.
function cancel(flight) {
  flight.over = true;
  if (flight.key !== null && inFlight.get(flight.key) === flight) inFlight.delete(flight.key);
  flight.request = null;
  if (flight.stream !== null && !flight.stream.destroyed) {
    counters.upstream_cancelled_total++;
    flight.stream.close(http2.constants.NGHTTP2_CANCEL);
  }
  release(flight);
}

function leave(conn, answer) {
  const flight = conn.flight;
  if (flight === null) return;
  conn.flight = null;
  flight.subs.delete(conn);
  flight.takers--;
  counters.subscribers_open--;
  if (answer && !conn.socket.destroyed) conn.socket.write(Z_LEFT);
  if (flight.subs.size === 0 && !flight.over) cancel(flight);
  else {
    release(flight);
    if (flight.long) trim(flight); // J2: the one that left holds the start no longer
  }
}

// ---- the response of the upstream

function onHead(flight, headers, raw) {
  if (flight.over || flight.head) return;
  flight.head = true;
  flight.status = Number(headers[':status']);
  let text = String(headers[':status']) + '\n';
  if (Array.isArray(raw)) {
    // Q7: the header fields as the upstream sent them, each once per value it sent
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const name = String(raw[i]);
      if (name.charCodeAt(0) !== 58) text += name + ': ' + raw[i + 1] + '\n';
    }
  } else {
    for (const name in headers) {
      if (name.charCodeAt(0) === 58) continue; // a pseudo-header
      const value = headers[name];
      if (Array.isArray(value)) for (const one of value) text += name + ': ' + one + '\n';
      else text += name + ': ' + value + '\n';
    }
  }
  const type = headers['content-type'];
  flight.events = typeof type === 'string' && type.slice(0, 17).toLowerCase() === 'text/event-stream';
  append(flight, frame(H, Buffer.from(text, 'latin1')));
}

function onData(flight, chunk) {
  if (flight.over || chunk.length === 0) return; // Q5: no frame without bytes
  flight.body += chunk.length;
  if (!flight.long && flight.body > joinBytes) goLong(flight); // J1, J2
  if (!flight.events) {
    if (chunk.length < LARGE) append(flight, frame(B, chunk));
    else {
      hold(flight, frameHead(B, chunk.length));
      hold(flight, chunk);
      touch(flight);
    }
    return;
  }
  // The cut. A line ends with LF, CR LF or CR alone; an event ends with the line end of an
  // empty line. `cuts` are the places in this chunk where an event ends.
  const n = chunk.length;
  let lineEmpty = flight.lineEmpty;
  let afterCR = flight.afterCR;
  let crEnds = flight.crEnds;
  let cuts = null;
  for (let i = 0; i < n; i++) {
    const c = chunk[i];
    if (c === 10) {
      if (afterCR) {
        afterCR = false; // the line feed of a CR LF
        if (crEnds) (cuts ??= []).push(i + 1);
      } else if (lineEmpty) (cuts ??= []).push(i + 1);
      else lineEmpty = true;
    } else {
      if (afterCR) {
        afterCR = false; // the carriage return stood alone: the event ended before this byte
        if (crEnds) (cuts ??= []).push(i);
      }
      if (c === 13) {
        crEnds = lineEmpty;
        lineEmpty = true;
        afterCR = true;
      } else lineEmpty = false;
    }
  }
  flight.lineEmpty = lineEmpty;
  flight.afterCR = afterCR;
  flight.crEnds = crEnds;
  if (cuts === null) {
    flight.parts.push(chunk);
    flight.partsLength += n;
    return;
  }
  const count = cuts.length;
  const last = cuts[count - 1];
  counters.events_total += count;
  if (flight.partsLength + last >= LARGE * count) {
    // large events: only the frame heads are new bytes, the payloads are the bytes as they came
    let from = 0;
    for (let j = 0; j < count; j++) {
      const to = cuts[j];
      hold(flight, frameHead(E, to - from + (j === 0 ? flight.partsLength : 0)));
      if (j === 0 && flight.partsLength > 0) {
        for (const part of flight.parts) hold(flight, part);
        flight.parts = [];
        flight.partsLength = 0;
      }
      if (to > from) hold(flight, from === 0 && to === n ? chunk : chunk.subarray(from, to));
      from = to;
    }
    if (last < n) {
      flight.parts.push(chunk.subarray(last));
      flight.partsLength = n - last;
    }
    touch(flight);
    return;
  }
  // small events: all that end in this chunk go into one buffer, frame heads and bytes, once
  const out = Buffer.allocUnsafe(flight.partsLength + last + 5 * count);
  let o = 0;
  let from = 0;
  for (let j = 0; j < count; j++) {
    const to = cuts[j];
    const length = to - from + (j === 0 ? flight.partsLength : 0);
    out[o] = E;
    out[o + 1] = length >>> 24;
    out[o + 2] = (length >>> 16) & 255;
    out[o + 3] = (length >>> 8) & 255;
    out[o + 4] = length & 255;
    o += 5;
    if (j === 0 && flight.partsLength > 0) {
      for (const part of flight.parts) {
        part.copy(out, o);
        o += part.length;
      }
      flight.parts = [];
      flight.partsLength = 0;
    }
    if (to > from) {
      chunk.copy(out, o, from, to);
      o += to - from;
    }
    from = to;
  }
  if (last < n) {
    flight.parts.push(chunk.subarray(last));
    flight.partsLength = n - last;
  }
  append(flight, out);
}

// ---- upstream sessions (section 8)

const sessions = []; // { session, open, limit, usable, waiting, flights }

function openSession() {
  const entry = { session: null, open: 0, limit: null, usable: true, waiting: [], flights: new Set(), counted: false };
  const session = http2.connect(upstream, CONNECT);
  entry.session = session;
  session.on('connect', () => {
    entry.counted = true;
    counters.upstream_sockets_open++;
    counters.upstream_sockets_total++;
    try {
      session.setLocalWindowSize(SESSION_WINDOW);
    } catch {
      // an older runtime: the default window stays
    }
  });
  session.on('remoteSettings', (settings) => {
    // the limit the upstream announced: from now on this session is used up to it
    entry.limit = typeof settings.maxConcurrentStreams === 'number' ? settings.maxConcurrentStreams : NO_LIMIT;
    const waiting = entry.waiting;
    entry.waiting = [];
    for (const flight of waiting) if (!flight.over) place(flight);
  });
  const lost = () => {
    // P3: what travels on a session that ends, ends with it
    if (!entry.usable && entry.flights.size === 0 && entry.waiting.length === 0) return;
    entry.usable = false;
    const waiting = entry.waiting;
    entry.waiting = [];
    for (const flight of waiting) finish(flight, 'connect', 'the upstream could not be reached');
    for (const flight of [...entry.flights]) finish(flight, flight.head ? 'cut' : 'connect', 'the upstream session ended');
    entry.flights.clear();
  };
  session.on('goaway', () => {
    // Q15: GOAWAY bars new requests on this session. The requests in flight on it go on
    // until the session ends (then `lost` ends what is left). Requests that had not gone
    // out yet were never sent: they are placed on another session.
    entry.usable = false;
    const waiting = entry.waiting;
    entry.waiting = [];
    for (const flight of waiting) if (!flight.over) place(flight);
  });
  session.on('error', lost);
  session.on('close', () => {
    lost();
    const at = sessions.indexOf(entry);
    if (at >= 0) sessions.splice(at, 1);
    if (entry.counted) counters.upstream_sockets_open--;
  });
  sessions.push(entry);
  return entry;
}

// P1, P2: the first session that can take another stream; a further one only when none can.
// Until a session's limit is known, a request waits for that announcement, never for
// another request.
function place(flight) {
  for (const entry of sessions) {
    if (!entry.usable) continue;
    if (entry.limit === null) {
      entry.waiting.push(flight);
      return;
    }
    if (entry.open < entry.limit) {
      start(flight, entry);
      return;
    }
  }
  openSession().waiting.push(flight);
}

function start(flight, entry) {
  const request = flight.request;
  flight.request = null;
  let stream;
  try {
    stream = entry.session.request(request.headers, { endStream: request.body.length === 0 });
  } catch (err) {
    if (entry.session.destroyed || entry.session.closed) finish(flight, 'connect', 'the upstream session ended');
    else finish(flight, 'bad', 'a header cannot be sent: ' + (err.code || 'error'));
    return;
  }
  flight.stream = stream;
  flight.session = entry;
  entry.flights.add(flight);
  entry.open++;
  counters.upstream_requests_total++;
  counters.upstream_streams_open++;
  if (request.body.length > 0) stream.end(request.body);
  stream.on('response', (headers, flags, raw) => onHead(flight, headers, raw));
  stream.on('data', (chunk) => onData(flight, chunk));
  // Was the response ended by the upstream in the regular way (END_STREAM)? The runtime ends
  // the readable side the same way when the stream is reset with the code NO_ERROR or its
  // session is closed. The difference: at a regular end the end of the data is pushed while
  // the stream is not closed yet; in the other cases the stream is closed first.
  let regular = false;
  const push = stream.push;
  stream.push = function (chunk, encoding) {
    if (chunk === null && !stream.closed && !stream.destroyed) regular = true;
    return push.call(stream, chunk, encoding);
  };
  stream.on('end', () => {
    // Q3: regular only when the upstream ended the stream itself and without a reset code
    const code = stream.rstCode;
    if (regular && (code === undefined || code === http2.constants.NGHTTP2_NO_ERROR)) finish(flight, 'ok');
    else finish(flight, flight.head ? 'cut' : 'connect', 'the upstream ended the response early');
  });
  stream.on('error', () => {});
  stream.on('close', () => {
    entry.open--;
    entry.flights.delete(flight);
    counters.upstream_streams_open--;
    finish(flight, flight.head ? 'cut' : 'connect', 'the upstream ended the response early');
  });
}

// ---- requests of the seats

// The request payload: `METHOD PATH`, header lines, an empty line, the body. null: not so.
function parseRequest(payload) {
  let at = payload.indexOf(10);
  if (at < 0) return null;
  const first = payload.latin1Slice(0, at);
  const space = first.indexOf(' ');
  if (space < 0) return null;
  const method = first.slice(0, space);
  const path = first.slice(space + 1);
  if ((method !== 'POST' && method !== 'GET') || path.charCodeAt(0) !== 47 || path.indexOf(' ') >= 0) return null;
  const headers = [];
  for (;;) {
    const from = at + 1;
    at = payload.indexOf(10, from);
    if (at < 0) return null; // no empty line
    if (at === from) break;
    const line = payload.latin1Slice(from, at);
    const colon = line.indexOf(':');
    if (colon < 1 || line.charCodeAt(colon + 1) !== 32) return null;
    const name = line.slice(0, colon);
    if (!NAME.test(name)) return null;
    headers.push([name, line.slice(colon + 2)]);
  }
  return { method, path, headers, body: payload.subarray(at + 1) };
}

function onRequest(conn, payload) {
  counters.requests_total++;
  const request = parseRequest(payload);
  if (request === null) {
    conn.socket.write(endFrame('bad', 'the request frame is not as the contract says'));
    return;
  }
  admit(conn, request);
}

// A request that could be read: it gets a kept answer (K4), joins the upstream request in
// flight under its key (C1), or starts one.
function admit(conn, request) {
  // F1: what goes upstream; section 6: the key
  const headers = { ':method': request.method, ':path': request.path, ':scheme': SCHEME, ':authority': AUTHORITY };
  const lines = [];
  let share = true;
  let keepFor = -1; // K2: the seconds of x-uplink-keep; -1: the request has no such header
  for (const [name, value] of request.headers) {
    if (name.startsWith('x-uplink-')) {
      if (name === 'x-uplink-coalesce' && value === 'off') share = false;
      else if (name === 'x-uplink-keep' && /^[0-9]+(\.[0-9]+)?$/.test(value)) keepFor = Number(value);
      continue;
    }
    if (NOT_FORWARDED.has(name)) continue;
    const before = headers[name];
    if (before === undefined) headers[name] = value;
    else if (Array.isArray(before)) before.push(value);
    else headers[name] = [before, value];
    if (!keyIgnore.has(name)) lines.push(name + ': ' + value + '\n');
  }
  let flight;
  let key = null;
  const keeps = keepFor >= 0 && keepBytes > 0;
  if (share || keeps) {
    lines.sort();
    key = createHash('sha256')
      .update(request.method + '\n' + request.path + '\n' + lines.join('') + '\n', 'latin1')
      .update(request.body)
      .digest('latin1');
  }
  if (keeps) {
    // K4: a kept answer that ended less than that many seconds ago is the answer
    const answer = kept.get(key);
    if (answer !== undefined && performance.now() - answer.endedAt < keepFor * 1000) {
      counters.answered_from_kept_total++;
      conn.flight = answer;
      conn.cursor = 0;
      conn.taken = 0;
      answer.subs.add(conn);
      answer.takers++;
      counters.subscribers_open++;
      pump(conn); // the same H, the same frames, Z ok: all of it is there
      return;
    }
  }
  if (share) flight = inFlight.get(key);
  const joins = flight !== undefined;
  if (!joins) {
    flight = new Flight(key);
    flight.request = { headers, body: request.body };
    if (share) inFlight.set(key, flight);
  }
  if (keeps) flight.keep = true;
  conn.flight = flight;
  conn.cursor = 0;
  conn.taken = 0;
  flight.subs.add(conn);
  flight.takers++;
  counters.subscribers_open++;
  if (joins) {
    counters.joined_total++; // C1: one more subscriber of the request in flight
    pump(conn); // from the first frame on, now
  } else place(flight);
}

function onSeatFrame(conn, type, payload) {
  if (type === R) {
    if (conn.flight !== null) return false; // F2
    onRequest(conn, payload);
    return true;
  }
  if (type === X) {
    // an X that crosses the Z of its response finds nothing to leave: it is passed over
    if (conn.flight !== null) leave(conn, true);
    return true;
  }
  if (conn.flight !== null) return false; // F2: S only between responses
  conn.socket.write(frame(S, Buffer.from(JSON.stringify(counters), 'latin1')));
  return true;
}

function onSeatData(conn, chunk) {
  conn.chunks.push(chunk);
  conn.have += chunk.length;
  if (conn.have < conn.need) return;
  const data = conn.chunks.length === 1 ? chunk : Buffer.concat(conn.chunks, conn.have);
  let at = 0;
  for (;;) {
    const left = data.length - at;
    if (left < 5) {
      conn.need = 5;
      break;
    }
    const type = data[at];
    const length = data.readUInt32BE(at + 1);
    if ((type !== R && type !== X && type !== S) || length > MAX_FRAME) {
      conn.socket.destroy(); // F5
      return;
    }
    if (left < 5 + length) {
      conn.need = 5 + length;
      break;
    }
    const payload = data.subarray(at + 5, at + 5 + length);
    at += 5 + length;
    if (!onSeatFrame(conn, type, payload)) {
      conn.socket.destroy(); // F5
      return;
    }
  }
  if (at < data.length) {
    const rest = at === 0 ? data : data.subarray(at);
    conn.chunks = [rest];
    conn.have = rest.length;
  } else {
    conn.chunks = [];
    conn.have = 0;
  }
}

const conns = new Set();
const server = net.createServer((socket) => {
  const conn = {
    socket, flight: null, cursor: 0, taken: 0, blocked: false, owed: new Set(), chunks: [], have: 0, need: 5,
  };
  conns.add(conn);
  if (TCP !== null) socket.setNoDelay(true);
  socket.on('data', (chunk) => onSeatData(conn, chunk));
  socket.on('drain', () => {
    conn.blocked = false;
    pump(conn);
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    conns.delete(conn);
    conn.chunks = [];
    leave(conn, false); // L1: a closed connection has left
    for (const owed of [...conn.owed]) settle(conn, owed);
  });
});

// ---- start and end (section 2, S1, S2)

let ending = false;
let listening = false;
function end() {
  if (ending) return;
  ending = true;
  try {
    server.close();
  } catch {
    // it never listened
  }
  for (const conn of conns) conn.socket.destroy();
  for (const entry of [...sessions]) entry.session.destroy();
  if (listening && TCP === null) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // gone already
    }
  }
  setImmediate(() => process.exit(0));
}

// S1: the end of standard input is looked for once the proxy listens, so `uplink ready`
// is printed also when the input has ended before.
function watchInput() {
  process.stdin.on('end', end);
  process.stdin.on('close', end);
  process.stdin.on('error', end);
  process.stdin.resume();
}

function listen() {
  const mask = process.umask(0o177); // the socket file is made with mode 600
  server.listen(socketPath, () => {
    process.umask(mask);
    listening = true;
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      // the mask did it
    }
    process.stdout.write('uplink ready\n');
    watchInput();
  });
  process.umask(mask);
}

server.on('error', (err) => {
  if (!listening) stop('cannot listen on ' + socketPath + ': ' + (err.code || err.message));
});

let there = null;
if (TCP === null) {
  try {
    there = fs.lstatSync(socketPath);
  } catch {
    there = null;
  }
}
if (TCP !== null) {
  server.listen(TCP, '127.0.0.1', () => {
    listening = true;
    process.stdout.write('uplink ready\nuplink tcp ' + server.address().port + '\n');
    watchInput();
  });
} else if (there === null) listen();
else if (!there.isSocket()) stop(socketPath + ' is there and is no socket file'); // Q2
else {
  // a socket file is there: it is replaced only when nothing answers on it
  const probe = net.connect(socketPath);
  probe.on('connect', () => {
    probe.destroy();
    stop('something answers on ' + socketPath + ' already');
  });
  probe.on('error', () => {
    try {
      fs.unlinkSync(socketPath);
    } catch (err) {
      stop('cannot replace ' + socketPath + ': ' + (err.code || err.message));
    }
    listen();
  });
}

process.on('SIGTERM', end);
process.on('SIGINT', end);
