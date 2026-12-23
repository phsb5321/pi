#!/usr/bin/env node
// seat.mjs: a simulated seat (contract sections 10 and 17).
//
//     node seat.mjs --mode direct --upstream http://127.0.0.1:H1PORT --workload FILE --seat I [--hold]
//     node seat.mjs --mode direct-http --upstream http://127.0.0.1:H1PORT --workload FILE --seat I [--hold]
//     node seat.mjs --mode uplink --socket PATH --workload FILE --seat I [--hold]
//
// It sends its requests of the workload file one after the other and does the same with
// every answer in every mode (T3): each event is parsed, the length of the content is
// added, and every body byte goes into one SHA-256 per request. In mode `direct` it is a
// `fetch` client that reads the body as a stream and cuts the events itself, the way a
// provider SDK does. Mode `direct-http` is the same seat on the leanest direct client the
// standard library gives: `node:http` (`node:https` for an https:// upstream) with a
// keep-alive agent in place of `fetch`; the cut and what is done with an event are the
// same code. In mode `uplink` the frames of the proxy bring the events.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { connect } from './client.mjs';

const MODES = ['direct', 'direct-http', 'uplink'];

function stop(text) {
  process.stderr.write('seat: ' + text + '\n'
    + 'usage: node seat.mjs --mode direct|direct-http --upstream URL --workload FILE --seat I [--hold]\n'
    + '       node seat.mjs --mode uplink --socket PATH --workload FILE --seat I [--hold]\n');
  process.exit(2);
}

const options = { mode: null, upstream: null, socket: null, workload: null, seat: null, hold: false };
{
  const words = process.argv.slice(2);
  for (let i = 0; i < words.length; i++) {
    if (words[i] === '--hold') {
      options.hold = true;
      continue;
    }
    const name = words[i].startsWith('--') ? words[i].slice(2) : '';
    if (!(name in options) || name === 'hold') stop('unknown option ' + words[i]);
    if (words[i + 1] === undefined) stop('the option ' + words[i] + ' needs a value');
    options[name] = words[++i];
  }
}
if (!MODES.includes(options.mode)) stop('--mode must be one of ' + MODES.join(', '));
if (options.mode !== 'uplink' && options.upstream === null) stop('--upstream is missing');
if (options.mode === 'uplink' && options.socket === null) stop('--socket is missing');
if (options.workload === null) stop('--workload is missing');
if (options.seat === null || !/^\d+$/.test(options.seat)) stop('--seat must be a number');
const seat = Number(options.seat);

let bodies;
const HEADERS = { 'content-type': 'application/json' };
try {
  const file = JSON.parse(fs.readFileSync(options.workload, 'utf8'));
  bodies = file.requests[seat];
  if (!Array.isArray(bodies)) throw new Error('no requests for seat ' + seat);
  // K6: the headers of the file go with every request; a direct seat leaves out the
  // names that start with `x-uplink-`: they are for the proxy alone
  if (file.headers !== undefined) {
    if (file.headers === null || typeof file.headers !== 'object' || Array.isArray(file.headers)) throw new Error('"headers" is no object');
    const forProxy = options.mode === 'uplink';
    for (const name of Object.keys(file.headers)) {
      if (forProxy || !name.toLowerCase().startsWith('x-uplink-')) HEADERS[name.toLowerCase()] = String(file.headers[name]);
    }
  }
} catch (err) {
  stop('the workload file cannot be used: ' + err.message);
}

const PATH = '/v1/chat/completions';
const digests = [];
let events = 0;
let bytes = 0;
let contentChars = 0;
let failed = 0;

// T3: what the seat does with one event, in every mode. The lines of the event, its
// `data` fields joined, the JSON parsed, the length of the content added.
function take(text) {
  events++;
  let data = null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line.startsWith('data:')) {
      const value = line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5);
      data = data === null ? value : data + '\n' + value;
    }
  }
  if (data === null || data === '[DONE]') return;
  const chunk = JSON.parse(data);
  const content = chunk.choices && chunk.choices[0] && chunk.choices[0].delta ? chunk.choices[0].delta.content : undefined;
  if (typeof content === 'string') contentChars += content.length;
}

// Where the first event of the text ends: after its empty line. -1: not yet.
function boundary(text) {
  let best = text.indexOf('\n\n');
  if (best >= 0) best += 2;
  let at = text.indexOf('\r\r');
  if (at >= 0 && (best < 0 || at + 2 < best)) best = at + 2;
  at = text.indexOf('\r\n\r\n');
  if (at >= 0 && (best < 0 || at + 4 < best)) best = at + 4;
  return best;
}

// The cut of the two direct modes: what has come is decoded, the whole events are taken.
function cut(text) {
  for (;;) {
    const end = boundary(text);
    if (end < 0) return text;
    take(text.slice(0, end));
    text = text.slice(end);
  }
}

// Mode direct: fetch, the body as a stream, a decoder, the events cut, each parsed.
async function direct(url, body) {
  const hash = createHash('sha256');
  let regular = false;
  try {
    const response = await fetch(url, { method: 'POST', headers: HEADERS, body });
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      bytes += value.length;
      text = cut(text + decoder.decode(value, { stream: true }));
    }
    regular = response.status === 200;
  } catch {
    regular = false;
  }
  digests.push(hash.digest('hex'));
  if (!regular) failed++;
}

// Mode direct-http: node:http or node:https, one keep-alive connection, the body as the
// socket brings it; the same decoder, the same cut, the same take.
// (node:http and node:https are loaded in this mode only: the seats of the other modes stay as they are)
let agent = null;
let library = null;
function directHttp(target, body) {
  return new Promise((resolve) => {
    const hash = createHash('sha256');
    let settled = false;
    const settle = (regular) => {
      if (settled) return;
      settled = true;
      digests.push(hash.digest('hex'));
      if (!regular) failed++;
      resolve();
    };
    const request = library.request({
      host: target.hostname, port: target.port, path: target.pathname, method: 'POST', agent,
      headers: { ...HEADERS, 'content-length': Buffer.byteLength(body) },
    }, (response) => {
      const decoder = new TextDecoder();
      let text = '';
      response.on('data', (value) => {
        if (settled) return;
        try {
          hash.update(value);
          bytes += value.length;
          text = cut(text + decoder.decode(value, { stream: true }));
        } catch {
          settle(false);
          response.destroy();
        }
      });
      response.on('end', () => settle(response.complete && response.statusCode === 200));
      response.on('error', () => settle(false));
      response.on('close', () => settle(false));
    });
    request.on('error', () => settle(false));
    request.end(body);
  });
}

// Mode uplink: the frames bring the events.
async function shared(up, body) {
  const hash = createHash('sha256');
  let status = 0;
  let regular = false;
  try {
    const end = await up.request({ path: PATH, headers: HEADERS, body }, {
      head(code) {
        status = code;
      },
      event(payload) {
        hash.update(payload);
        bytes += payload.length;
        take(payload.toString('utf8'));
      },
      body(payload) {
        hash.update(payload);
        bytes += payload.length;
      },
    });
    regular = end.end === 'ok' && status === 200;
  } catch {
    regular = false;
  }
  digests.push(hash.digest('hex'));
  if (!regular) failed++;
}

const started = process.hrtime.bigint();
let up = null;
let url = null;
let target = null;
if (options.mode === 'uplink') {
  try {
    up = await connect(options.socket);
  } catch (err) {
    stop('the proxy cannot be reached at ' + options.socket + ': ' + (err.code || err.message));
  }
} else {
  url = options.upstream.replace(/\/+$/, '') + PATH;
  if (options.mode === 'direct-http') {
    try {
      target = new URL(url);
    } catch {
      stop('--upstream is not a URL');
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') stop('--upstream must be http:// or https://');
    library = (await import(target.protocol === 'https:' ? 'node:https' : 'node:http')).default;
    agent = new library.Agent({ keepAlive: true, maxSockets: 1 });
  }
}
for (const one of bodies) {
  const body = JSON.stringify(one);
  if (up !== null) await shared(up, body);
  else if (agent !== null) await directHttp(target, body);
  else await direct(url, body);
  // Q21: the next request goes out in the next turn of the event loop, in every mode. Sent
  // in the very turn in which a body ended, `fetch` does not find its connection free yet
  // and opens a second one for good: a seat would then hold two upstream sockets, not one.
  await new Promise((resolve) => setImmediate(resolve));
}
const cpu = process.cpuUsage();
process.stdout.write(JSON.stringify({
  seat, mode: options.mode, requests: bodies.length, events, bytes, content_chars: contentChars,
  digest: createHash('sha256').update(digests.join('')).digest('hex'),
  wall_ms: Number((process.hrtime.bigint() - started) / 1000000n),
  cpu_user_us: cpu.user, cpu_system_us: cpu.system, failed,
}) + '\n');

function end() {
  if (up !== null) up.close();
  process.exit(failed === 0 ? 0 : 1);
}
if (options.hold) {
  // S1: with --hold the seat stays as it is until its standard input ends
  process.stdin.on('end', end);
  process.stdin.on('close', end);
  process.stdin.on('error', end);
  process.stdin.resume();
} else end();
