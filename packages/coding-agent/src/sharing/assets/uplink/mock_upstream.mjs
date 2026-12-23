#!/usr/bin/env node
// mock_upstream.mjs: an OpenAI-compatible upstream for tests and benchmarks (contract section 9).
//
//     node mock_upstream.mjs [--h1-port N] [--h2-port N] [--tls CERTFILE]
//
// With --tls it makes a key pair and a self-signed certificate for 127.0.0.1 when it starts,
// writes the certificate (never the key) to CERTFILE and serves both ports over TLS (X2).
//
// HTTP/1.1 on one port and HTTP/2 cleartext on another, both on 127.0.0.1, with the same
// answers. Prints `mock ready H1PORT H2PORT`. Ends when its standard input ends (S1).
// A line `stats` on standard input is answered with a line `stats {...}` on standard
// output: the counters of M3 without a connection of its own.
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import fs from 'node:fs';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

function option(name) {
  const at = process.argv.indexOf(name);
  if (at < 0) return 0;
  const value = Number(process.argv[at + 1]);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    process.stderr.write('mock_upstream: ' + name + ' needs a port number\n');
    process.exit(2);
  }
  return value;
}

const stats = {
  requests_total: 0, distinct_bodies: 0,
  h1_connections_open: 0, h1_connections_total: 0, h1_connections_max_open: 0,
  h2_sessions_open: 0, h2_sessions_total: 0, h2_sessions_max_open: 0,
  streams_open: 0, streams_max_open: 0, cancelled_by_peer: 0,
};
const bodies = new Set();
const DONE = 'data: [DONE]\n\n';

function whole(value, fallback, least) {
  return Number.isInteger(value) && value >= least ? value : fallback;
}

function pause(value) {
  return typeof value === 'number' && value > 0 && value < 600000 ? value : 0;
}

// What the answer to a request body is: a function of its bytes alone (M1).
function plan(body) {
  let request = null;
  try {
    request = JSON.parse(body.toString('utf8'));
  } catch {
    request = null;
  }
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return { status: 400, error: 'the body is not a JSON object' };
  }
  const mock = request.mock !== null && typeof request.mock === 'object' ? request.mock : {};
  const digest = createHash('sha256').update(body).digest('hex');
  const made = {
    status: whole(mock.status, 200, 100),
    stream: request.stream === true,
    events: whole(mock.events, 40, 0),
    eventBytes: whole(mock.event_bytes, 120, 0),
    gap: pause(mock.gap_ms),
    first: pause(mock.first_ms),
    failAfter: whole(mock.fail_after_events, -1, 0),
    id: 'chatcmpl-' + digest.slice(0, 24),
    created: 1700000000 + (parseInt(digest.slice(0, 6), 16) % 1000000),
    model: JSON.stringify(typeof request.model === 'string' ? request.model : 'mock-1'),
    pool: '',
  };
  made.pool = (digest + ' ').repeat(Math.ceil((made.eventBytes + 65) / 65));
  if (made.status !== 200) made.error = 'mock status ' + made.status;
  return made;
}

function textOf(made, k) {
  return made.pool.substr(k % 65, made.eventBytes);
}

function usageOf(made) {
  const completion = made.events * Math.ceil(made.eventBytes / 4);
  return '{"prompt_tokens":16,"completion_tokens":' + completion + ',"total_tokens":' + (16 + completion) + '}';
}

function eventOf(made, k) {
  const head = 'data: {"id":"' + made.id + '","object":"chat.completion.chunk","created":' + made.created
    + ',"model":' + made.model + ',"choices":[{"index":0,"delta":{'
    + (k === 0 ? '"role":"assistant",' : '') + '"content":"' + textOf(made, k) + '"},"finish_reason":';
  if (k === made.events - 1) return head + '"stop"}],"usage":' + usageOf(made) + '}\n\n';
  return head + 'null}]}\n\n';
}

function wholeAnswer(made) {
  let content = '';
  for (let k = 0; k < made.events; k++) content += textOf(made, k);
  return '{"id":"' + made.id + '","object":"chat.completion","created":' + made.created + ',"model":' + made.model
    + ',"choices":[{"index":0,"message":{"role":"assistant","content":"' + content
    + '"},"finish_reason":"stop"}],"usage":' + usageOf(made) + '}\n';
}

// One answer. `out` hides whether the request came by HTTP/1.1 or by HTTP/2.
function answer(out, body) {
  stats.requests_total++;
  const seen = createHash('sha256').update(body).digest('latin1');
  if (!bodies.has(seen)) {
    bodies.add(seen);
    stats.distinct_bodies++;
  }
  const made = plan(body);
  const begin = () => {
    if (out.gone()) return;
    if (made.error !== undefined) {
      const headers = { 'content-type': 'application/json' };
      if (made.status === 429) headers['retry-after'] = '1';
      out.head(made.status, headers);
      out.end(JSON.stringify({ error: { message: made.error, type: 'mock_error', code: made.status } }) + '\n');
      return;
    }
    if (!made.stream) {
      out.head(200, { 'content-type': 'application/json' });
      out.end(wholeAnswer(made));
      return;
    }
    out.head(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    let k = 0;
    const step = () => {
      if (out.gone()) return;
      for (;;) {
        if (made.failAfter >= 0 && k >= made.failAfter) {
          out.cut();
          return;
        }
        if (k >= made.events) {
          out.end(DONE);
          return;
        }
        const last = k === made.events - 1 && !(made.failAfter >= 0 && made.events >= made.failAfter + 1);
        if (last) {
          out.end(eventOf(made, k) + DONE);
          return;
        }
        const room = out.write(eventOf(made, k));
        k++;
        if (made.gap > 0) {
          setTimeout(step, made.gap);
          return;
        }
        if (!room) {
          out.drained(step);
          return;
        }
        if (k % 32 === 0) {
          setImmediate(step);
          return;
        }
      }
    };
    if (made.gap > 0) setTimeout(step, made.gap);
    else step();
  };
  if (made.first > 0) setTimeout(begin, made.first);
  else begin();
}

function route(method, path, out, read) {
  if (method === 'GET' && path === '/mock/stats') {
    out.head(200, { 'content-type': 'application/json' });
    out.end(JSON.stringify(stats) + '\n');
    return;
  }
  if (method === 'POST' && path === '/v1/chat/completions') {
    stats.streams_open++;
    if (stats.streams_open > stats.streams_max_open) stats.streams_max_open = stats.streams_open;
    out.counted = true;
    read((body) => answer(out, body));
    return;
  }
  out.head(404, { 'content-type': 'application/json' });
  out.end(JSON.stringify({ error: { message: 'no such path', type: 'mock_error', code: 404 } }) + '\n');
}

function closed(out, finished) {
  if (!out.counted) return;
  out.counted = false;
  stats.streams_open--;
  if (!finished && !out.wasCut) stats.cancelled_by_peer++;
}

// ---- TLS (section 16, X2): a key pair and a self-signed certificate, made at the start.
// The certificate is written in DER by hand; the key stays in this process.

const derLength = (n) => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}
const seq = (...parts) => der(0x30, ...parts);
function oid(text) {
  const numbers = text.split('.').map(Number);
  const bytes = [numbers[0] * 40 + numbers[1]];
  for (const value of numbers.slice(2)) {
    const stack = [value & 127];
    for (let rest = value >> 7; rest; rest >>= 7) stack.unshift((rest & 127) | 128);
    bytes.push(...stack);
  }
  return der(0x06, Buffer.from(bytes));
}
const integer = (bytes) => der(0x02, bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
const utcTime = (date) => der(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));

function selfSigned() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const name = seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from('uplink mock')))));
  const algorithm = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const altNames = seq(oid('2.5.29.17'), der(0x04, seq(der(0x87, Buffer.from([127, 0, 0, 1])))));
  const basic = seq(oid('2.5.29.19'), der(0x01, Buffer.from([0xff])), der(0x04, seq(der(0x01, Buffer.from([0xff])))));
  const serial = randomBytes(8);
  serial[0] = (serial[0] & 0x3f) | 0x40; // positive, and no byte to spare
  const now = Date.now();
  const body = seq(der(0xa0, integer(Buffer.from([2]))), integer(serial), algorithm, name,
    seq(utcTime(new Date(now - 3600e3)), utcTime(new Date(now + 7 * 86400e3))), name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(altNames, basic)));
  const signature = sign('sha256', body, privateKey);
  const whole = seq(body, algorithm, der(0x03, Buffer.from([0]), signature));
  return {
    cert: '-----BEGIN CERTIFICATE-----\n' + whole.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n',
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

let secure = null; // { cert, key } with --tls
{
  const at = process.argv.indexOf('--tls');
  if (at >= 0) {
    const file = process.argv[at + 1];
    if (file === undefined || file === '' || file.startsWith('--')) {
      process.stderr.write('mock_upstream: --tls needs a file for the certificate\n');
      process.exit(2);
    }
    secure = selfSigned();
    try {
      fs.writeFileSync(file, secure.cert);
    } catch (err) {
      process.stderr.write('mock_upstream: the certificate cannot be written: ' + (err.code || err.message) + '\n');
      process.exit(2);
    }
  }
}

// ---- HTTP/1.1 (over TLS with --tls)

const onH1 = (req, res) => {
  const out = {
    counted: false, wasCut: false,
    head: (status, headers) => res.writeHead(status, headers),
    write: (text) => res.write(text),
    end: (text) => res.end(text),
    // what was written leaves first: the cut comes a moment after the last event
    cut: () => { out.wasCut = true; setTimeout(() => res.socket.destroy(), 10); },
    drained: (fn) => res.once('drain', fn),
    gone: () => res.destroyed || res.writableEnded,
  };
  res.on('close', () => closed(out, res.writableFinished));
  route(req.method, req.url, out, (take) => {
    const pieces = [];
    req.on('data', (piece) => pieces.push(piece));
    req.on('end', () => take(Buffer.concat(pieces)));
  });
};
const h1 = secure === null ? http.createServer(onH1) : https.createServer({ cert: secure.cert, key: secure.key }, onH1);
const h1Sockets = new Set();
h1.on('connection', (socket) => {
  h1Sockets.add(socket);
  stats.h1_connections_open++;
  stats.h1_connections_total++;
  if (stats.h1_connections_open > stats.h1_connections_max_open) stats.h1_connections_max_open = stats.h1_connections_open;
  socket.setNoDelay(true);
  socket.on('close', () => {
    h1Sockets.delete(socket);
    stats.h1_connections_open--;
  });
});
h1.keepAliveTimeout = 600000;

// ---- HTTP/2: cleartext, or over TLS (ALPN h2) with --tls

const H2_SETTINGS = { initialWindowSize: 1048576 };
const h2 = secure === null ? http2.createServer({ settings: H2_SETTINGS })
  : http2.createSecureServer({ cert: secure.cert, key: secure.key, settings: H2_SETTINGS });
const h2Sessions = new Set();
h2.on('session', (session) => {
  h2Sessions.add(session);
  stats.h2_sessions_open++;
  stats.h2_sessions_total++;
  if (stats.h2_sessions_open > stats.h2_sessions_max_open) stats.h2_sessions_max_open = stats.h2_sessions_open;
  session.on('error', () => {});
  session.on('close', () => {
    h2Sessions.delete(session);
    stats.h2_sessions_open--;
  });
});
h2.on('stream', (stream, headers) => {
  let finished = false;
  const out = {
    counted: false, wasCut: false,
    head: (status, more) => stream.respond({ ':status': status, ...more }),
    write: (text) => stream.write(text),
    end: (text) => { finished = true; stream.end(text); },
    // destroy with an error resets the stream (RST_STREAM, INTERNAL_ERROR) without ending it first
    cut: () => { out.wasCut = true; setTimeout(() => stream.destroy(new Error('cut')), 10); },
    drained: (fn) => stream.once('drain', fn),
    gone: () => stream.destroyed || stream.closed || stream.writableEnded,
  };
  stream.on('error', () => {});
  stream.on('close', () => closed(out, finished && stream.rstCode === http2.constants.NGHTTP2_NO_ERROR));
  route(headers[':method'], headers[':path'], out, (take) => {
    const pieces = [];
    stream.on('data', (piece) => pieces.push(piece));
    stream.on('end', () => take(Buffer.concat(pieces)));
  });
});

// ---- start, and the end at the end of standard input (S1)

let ending = false;
function end() {
  if (ending) return;
  ending = true;
  h1.close();
  h2.close();
  for (const socket of h1Sockets) socket.destroy();
  for (const session of h2Sessions) session.destroy();
  setImmediate(() => process.exit(0));
}

let typed = '';
process.stdin.on('data', (piece) => {
  typed += piece.toString('latin1');
  let at;
  while ((at = typed.indexOf('\n')) >= 0) {
    const line = typed.slice(0, at).trim();
    typed = typed.slice(at + 1);
    if (line === 'stats') process.stdout.write('stats ' + JSON.stringify(stats) + '\n');
  }
});
process.stdin.on('end', end);
process.stdin.on('close', end);
process.stdin.on('error', end);

const h1Port = option('--h1-port');
const h2Port = option('--h2-port');
h1.listen(h1Port, '127.0.0.1', () => {
  h2.listen(h2Port, '127.0.0.1', () => {
    process.stdout.write('mock ready ' + h1.address().port + ' ' + h2.address().port + '\n');
  });
});
for (const server of [h1, h2]) {
  server.on('error', (err) => {
    process.stderr.write('mock_upstream: ' + err.message + '\n');
    process.exit(2);
  });
}
