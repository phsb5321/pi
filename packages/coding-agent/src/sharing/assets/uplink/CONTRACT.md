# Contract: uplink, revision 2

One proxy process stands between many seats and one OpenAI-compatible upstream. Every seat talks to it over a Unix
socket with a small frame protocol; the proxy holds the HTTP connections, cuts each streamed response into events
once, and gives the same bytes to every seat that asked for them.

Revision 2 changes no sentence of sections 1 to 13. It adds sections 14 to 19 (what is new) and section 20 (how
the places are to be read that revision 1 left open).

Words. A **seat** is a client process. A **request** is one `R` frame of a seat. An **upstream request** is one HTTP
request that the proxy sends. A **subscriber** of an upstream request is a seat connection that waits for its
response. An upstream request is **in flight** from the moment the proxy has taken the `R` frame that started it
until its response has ended or it was cancelled. **Upstream** is the HTTP server behind the proxy.

## 1. Files, language, conduct of every process

- Node 22, standard library only (`node:` modules), ES modules in `.mjs` files. No package, no build step.
- Files: `uplink.mjs` (the proxy), `client.mjs` (the seat's side of the frame protocol, a library), `mock_upstream.mjs`,
  `seat.mjs` (a simulated seat), `workload.mjs`, `bench.mjs`, `compare.mjs`, `tests/` (`node:test`), `check.sh`.
- S1. Every process of the kit ends by itself when its standard input reaches its end: it closes what it holds and
  exits with code 0. That is how a test or a benchmark ends its helpers.
- S2. No file of the kit sends a signal to any process: no `process.kill`, no `.kill(` on a child, no shell command
  that kills. The proxy takes SIGTERM and SIGINT like the end of standard input.
- S3. Every `node` that a script of the kit starts gets `--max-old-space-size=512`.
- S4. The kit uses `127.0.0.1` and Unix sockets only. It reads `/proc` and writes nothing there.

## 2. The proxy

    node uplink.mjs --socket PATH --upstream URL [--key-ignore NAME,NAME...]

- `--socket PATH`: the Unix stream socket to listen on. The socket file has mode 600. A file already at PATH is
  replaced only when nothing answers on it; when something does, the proxy exits with code 2. The file is removed
  at the end.
- `--upstream URL`: `http://HOST:PORT`. The proxy speaks HTTP/2 over cleartext TCP to it, with prior knowledge.
  (`https://` with HTTP/2 over TLS may be built; nothing in this contract tests it.)
- `--key-ignore`: header names that are left out of the key of section 6.
- When it listens it prints the line `uplink ready` on standard output. Notes go to standard error.
- Exit codes: 0 after a clean end, 2 for a usage error.

## 3. Frames

A frame is one type byte (an ASCII letter), a length of 4 bytes (unsigned, big-endian), and that many payload bytes.

| Type | From | Payload |
|---|---|---|
| `R` | seat | a request: head, then body (below) |
| `X` | seat | empty: the seat leaves the response it is waiting for |
| `S` | seat | empty: the seat asks for the counters |
| `H` | proxy | the head of the response: `STATUS` and a line feed, then one line `name: value` and a line feed per response header, as the upstream sent them (names in lower case, pseudo-headers left out) |
| `E` | proxy | one event of an event stream: its bytes exactly as the upstream sent them, the empty line that ends it included |
| `B` | proxy | bytes of a body that is no event stream, in pieces whose boundaries mean nothing; or the bytes after the last event of an event stream that ended without an empty line |
| `Z` | proxy | the end of the response: one word, optionally a line feed and a note for people. `ok`, `cut`, `connect`, `left` or `bad` |
| `S` | proxy | the counters as one JSON object |

The request payload: `METHOD PATH` and a line feed; then zero or more lines `name: value` and a line feed; then one
line feed; then the body bytes (possibly none). METHOD is `POST` or `GET`. PATH starts with `/`. A header name is
lower-case letters, digits and hyphens.

- F1. The proxy sends every header of the request upstream as it is, except `host`, `connection`, `keep-alive`,
  `proxy-connection`, `transfer-encoding`, `upgrade`, `te`, `content-length` and every name that starts with
  `x-uplink-`. It looks at no other header and treats their values as opaque bytes.
- F2. One request at a time per connection. After `R` the seat may send only `X` until `Z` has come. After `Z` the
  connection takes the next `R` or an `S`.
- F3. For one request the proxy sends: at most one `H`; then zero or more `E` and `B`; then exactly one `Z`.
  With `Z connect` and `Z bad` there is no `H`.
- F4. `Z ok`: the upstream ended the response in the regular way, whatever its status. `Z cut`: the response began
  and then ended in another way (the stream was reset, the connection was lost). `Z connect`: no response head came
  (the upstream could not be reached, or the connection ended first). `Z left`: the answer to `X`. `Z bad`: the
  request frame was not as this section says; nothing was sent upstream.
- F5. A frame of an unknown type, a length above 64 MiB, or a frame that F2 does not allow: the proxy closes that
  connection and treats it as a seat that left.
- F6. The counters of `S` (integers): `subscribers_open`, `requests_total`, `joined_total` (requests that joined an
  upstream request in flight), `upstream_requests_total`, `upstream_streams_open`, `upstream_sockets_open`,
  `upstream_sockets_total`, `upstream_cancelled_total`, `events_total` (events cut from upstream bodies),
  `responses_held` (responses whose bytes the proxy still holds).

## 4. Responses: the same bytes, cut once

- B1. A response whose `content-type` starts with `text/event-stream` (in any case) is an event stream. Every other
  response is a plain body and travels in `B` frames.
- B2. Lines of an event stream end with a line feed, with a carriage return followed by a line feed, or with a
  carriage return alone. An event ends with an empty line: a line with nothing before its line end. An `E` frame
  holds the bytes from the end of the frame before it (or from the start of the body) through the line end of the
  first empty line after that. So a line end that follows an event directly is an `E` frame of its own.
- B3. A carriage return at the very end of what has arrived is not judged until the next byte or the end of the
  body shows whether a line feed follows.
- B4. When the body ends, bytes after the last event travel in one `B` frame.
- B5. For every subscriber, the payloads of all `E` and `B` frames of a response, joined in order, are the body the
  upstream sent, byte for byte, however the body was cut into pieces on its way.
- B6. All subscribers of one upstream request get the same `H` and the same sequence of `E` frames.
- B7. The proxy adds no waiting of its own: a frame goes to a subscriber as soon as it exists and that subscriber's
  connection can take it.

## 5. One copy, many readers

- W1. A subscriber that reads slowly or not at all delays no other subscriber.
- W2. The bytes of a response exist once in the proxy, whoever reads them. What a subscriber has not taken yet stays
  in that one copy. The proxy never drops bytes, never closes a connection, and never stops reading the upstream
  because a subscriber is slow.
- W3. The copy is released when the response has ended and every subscriber has taken all of it or left.

## 6. Requests that are the same share one upstream request

The key of a request is the SHA-256 of: METHOD, a line feed, PATH, a line feed, the header lines that F1 forwards
(each `name: value` and a line feed, without the names of `--key-ignore`), sorted by their bytes, a line feed, and
the body.

- C1. While an upstream request with a key is in flight, a request with the same key starts no upstream request.
  Its seat becomes one more subscriber and gets `H` and every frame from the first one on, then the rest as it
  comes, then the same `Z`.
- C2. A request that arrives after the response has ended, or after the upstream request was cancelled, starts a
  new upstream request.
- C3. A request with the header `x-uplink-coalesce: off` joins nothing and nothing joins it.
- C4. Two requests whose forwarded headers differ in any byte have different keys.

## 7. Leaving, and when the upstream is cancelled

- L1. A subscriber leaves by `X` (it gets `Z left` and no further frame of that response) or by closing its
  connection.
- L2. An upstream request is cancelled when, and only when, it is in flight and its last subscriber has left.
- L3. To cancel, the proxy resets that one HTTP/2 stream (RST_STREAM with the code CANCEL). It closes no upstream
  connection for it, touches no other stream, and signals no process.
- L4. While one subscriber remains, the upstream request goes on, and that subscriber gets every frame and the
  regular `Z`.

## 8. Upstream connections

- P1. All upstream requests travel on one HTTP/2 session. A further session is opened only when no open session
  can take another stream, by the limit the upstream announced. Sessions stay open for later requests.
- P2. No request waits for another request to finish.
- P3. When a session ends (lost, or the upstream sends GOAWAY), the upstream requests on it end with `cut`, or with
  `connect` if no head had come; the next request opens a new session. Revision 1 does not send a request again.

## 9. The mock upstream

    node mock_upstream.mjs [--h1-port N] [--h2-port N]

It listens on `127.0.0.1` with HTTP/1.1 on one port and HTTP/2 cleartext on another (0 or absent: a free port) and
prints `mock ready H1PORT H2PORT`. Both ports give the same answers.

- `POST /v1/chat/completions` with a JSON object as body. `"stream": true` gives an event stream of
  `chat.completion.chunk` events (`data: ` and one JSON object per event, events ended by two line feeds), the last
  of them with `finish_reason` and `usage`, then `data: [DONE]`; without it one `chat.completion` JSON body.
- M1. The answer is a function of the bytes of the request body alone: the same body gives the same bytes.
- M2. The member `"mock"` of the request (an object, all members optional) shapes the answer: `events` (default
  40), `event_bytes` (size of the text in each event, default 120), `gap_ms` (pause before each event, default 0),
  `first_ms` (pause before the head, default 0), `status` (default 200; another status gives a JSON body with an
  `error` object, and `retry-after: 1` for 429), `fail_after_events` (after that many events the response is cut:
  the HTTP/2 stream is reset, the HTTP/1.1 connection destroyed).
- M3. `GET /mock/stats` gives a JSON object of integers: `requests_total`, `distinct_bodies`,
  `h1_connections_open`, `h1_connections_total`, `h1_connections_max_open`, `h2_sessions_open`,
  `h2_sessions_total`, `h2_sessions_max_open`, `streams_open`, `streams_max_open`, `cancelled_by_peer` (requests
  whose stream the client reset, or whose connection the client closed, before the answer had ended).

## 10. The simulated seat

    node seat.mjs --mode direct --upstream http://127.0.0.1:H1PORT --workload FILE --seat I [--hold]
    node seat.mjs --mode uplink --socket PATH --workload FILE --seat I [--hold]

- T1. The workload file is `{"seats": N, "requests": [[BODY, ...], ...]}`: `requests[I]` is the list of request
  bodies (JSON objects) of seat I, in order. The seat sends each as `JSON.stringify(BODY)` to
  `POST /v1/chat/completions` with `content-type: application/json`, one after the other, the next as soon as the
  one before has ended.
- T2. In mode `direct` the seat uses the global `fetch` against the HTTP/1.1 port, reads the body as a stream and
  cuts it into events itself. In mode `uplink` it uses `client.mjs` and takes the events as the frames bring them.
- T3. In both modes the seat does the same with the answer: for every event whose data is not `[DONE]` it parses
  the JSON and adds the length of `choices[0].delta.content`; and it feeds every body byte, in order, to one
  SHA-256 per request.
- T4. At the end it prints one line of JSON: `seat`, `mode`, `requests`, `events`, `bytes`, `content_chars`,
  `digest` (the SHA-256, in hex, of the per-request digests joined in order), `wall_ms`, `cpu_user_us`,
  `cpu_system_us` (its own reading), `failed` (requests that did not end regularly with status 200). With `--hold`
  it then waits for the end of its standard input. Exit code 0, or 1 when `failed` is not 0.
- T5. The digest of a seat is the same in both modes for the same workload file.

## 11. The workloads

    node workload.mjs --kind wave|unique|broadcast|fast --seats N --out FILE [--events E --event-bytes B --gap-ms G]

Every seat has 10 requests, each answered by 200 events with 120 bytes of text and a pause of 4 ms (the options
change the three numbers). Nothing is random.

- `wave`, the workload of section 13: request 1 is the same for all seats; requests 2 to 4 are the same within a
  team of four seats (seats 0 to 3, 4 to 7 and so on) and differ between teams; requests 5 to 10 belong to one seat
  alone.
- `unique`: no two requests of the file are the same.
- `broadcast`: request k is the same for all seats, for every k.
- `fast`: one request per seat, all different, 20000 events of 200 bytes without a pause: for throughput.

## 12. The benchmark

    node bench.mjs --mode direct|uplink --workload FILE --out FILE
    node compare.mjs DIRECT.json UPLINK.json

`bench.mjs` starts the mock, the proxy (mode `uplink`) and all seats of the file with `--hold`, each as a process of
its own, and ends them by S1.

- N1. While the seats work it reads, every 250 ms and once more when all have printed their line, for each seat
  and for the proxy: `Rss`, `Pss`, `Pss_Anon`, and `Private_Clean` plus `Private_Dirty` from
  `/proc/PID/smaps_rollup`; user and system time from `/proc/PID/stat`; the number of entries of `/proc/PID/fd`.
- N2. Upstream sockets are counted in two ways: the mock's own counters, and the established TCP connections to
  the mock's two ports in `/proc/net/tcp`.
- N3. The output is one JSON object: `mode`, `seats`, `wall_s`; for the sum over all seats plus the proxy, at the
  last reading and as the highest reading of each: `rss_kb`, `pss_kb`, `pss_anon_kb`, `private_kb`, `fds`; `cpu_s`
  (user plus system, all seats plus the proxy, at the last reading); the same numbers for the proxy alone;
  `upstream_sockets` (both ways, at the last reading and the highest); `upstream_requests` (the mock's count);
  `bytes_per_s` and `events_per_s` (all seats together, over `wall_s`); `digests` (one per seat);
  `benchmark_peak_rss_kb` (the highest sum of `Rss` over every process the benchmark started, the mock included).
- N4. `compare.mjs` prints, for `rss_kb`, `pss_kb`, `private_kb` and `cpu_s`, both values and the reduction in
  percent, the upstream sockets and upstream requests of both, whether all digests are equal, and for each line of
  section 13 that it can judge `met` or `not met`.

## 13. What the order asks, on the workload `wave` with 32 seats

- A1. Upstream sockets with the proxy: at most 8, by both counts of N2. Direct clients: 32.
- A2. The sums over clients plus proxy of RSS, of PSS and of CPU seconds are each at least 30 percent lower than
  the sums over the direct clients. Each is reported by itself, private memory beside them, and the same for the
  workloads `unique` and `broadcast`.
- A3. 300 cases with random cuts of the body and with errors: every subscriber's frames are the upstream's bytes.
- A4. With one of 32 subscribers of one response not reading, the other 31 get all of it in time.
- A5. The upstream request is cancelled only when the last subscriber has left; no process is signalled.
- A6. `check.sh` runs everything offline in under 10 minutes and ends with `CHECK: ok` or `CHECK: FAILED`.
## 14. Revision 2: how long an answer can be joined

Holding every answer in flight from its first byte costs its size. For answers of ordinary size that is nothing;
for a very long one it is not. Nobody is refused, delayed or cut off by the rule below: it only says until when a
second request can still share the first one's answer.

- J1. `--join-bytes N` (default 8388608) is the join window. While the body of an answer in flight is not longer
  than the window, the proxy holds all of it and rule C1 applies.
- J2. Once the body is longer than the window, a request with the same key starts a new upstream request (which is
  then the one in flight under that key), and the proxy releases the bytes at the start of the long answer as soon
  as every subscriber it has taken them.
- J3. Bytes that a subscriber has not taken yet are never released, whatever their number (W2 stands).

## 15. Revision 2: seats that speak plain HTTP

    node uplink.mjs --socket PATH --upstream URL --listen-http PORT

With `--listen-http` the proxy also listens on `127.0.0.1` with HTTP/1.1 (PORT 0: a free port) and prints
`uplink http PORT` after `uplink ready`. A seat that cannot speak frames points its base URL there.

- G1. An HTTP request to that port is a request like an `R` frame with the same method, path, headers and body:
  the same key, the same sharing, the same forwarding (F1).
- G2. The answer carries the upstream's status and headers (without `connection`, `keep-alive`,
  `transfer-encoding` and `content-length`) and the upstream's body bytes, unchanged and in order, with chunked
  transfer encoding; bytes go out as soon as they exist and the connection can take them (B7, W1, W2).
- G3. A client that closes its connection before the answer has ended is a seat that left (L1 to L4).
- G4. Where a frame seat would get `Z cut`, the connection is closed without the last chunk. Where it would get
  `Z connect`, the answer is status 502 with a JSON body whose `error.type` is `uplink_connect`. A request the
  proxy cannot read is answered with status 400.
- G5. A connection stays open for further requests.

## 16. Revision 2: TLS

- X1. `--upstream https://HOST:PORT`: HTTP/2 over TLS (ALPN `h2`). `--ca FILE` adds the certificates of FILE (PEM)
  to the ones the proxy trusts.
- X2. `mock_upstream.mjs --tls CERTFILE`: the mock makes a key pair and a self-signed certificate for `127.0.0.1`
  when it starts, writes the certificate (never the key) to CERTFILE, and serves both ports over TLS. No key and no
  certificate is a file of the kit.
- X3. The direct seat reaches a TLS mock with `--upstream https://127.0.0.1:PORT` and the environment variable
  `NODE_EXTRA_CA_CERTS=CERTFILE`. `bench.mjs --tls` runs a mode over TLS on both sides: the direct seats each
  hold their own TLS session, the proxy holds one.
- X4. Everything of sections 3 to 8 holds over TLS as well.

## 17. Revision 2: more seats to compare with

- `seat.mjs --mode direct-http`: as `direct`, with `node:http` (or `node:https`) and a keep-alive agent in place
  of `fetch`: the leanest direct client the standard library gives.
- `seat.mjs --mode uplink-http --upstream http://127.0.0.1:PORT`: `fetch` against the proxy's HTTP listener: what
  a seat gets that is only given another base URL.
- T3 and T5 hold for all four modes. Section 13 stays as it is (`direct` against `uplink`); the other two are
  reported beside it.

## 18. Revision 2, second part of the order: answers that are kept

- K1. `--keep-bytes N` (default 0: nothing is kept) is the room for kept answers.
- K2. A request with the header `x-uplink-keep: SECONDS` says: an answer to exactly this request stays good for
  that long. The header is not forwarded and is not part of the key.
- K3. When an answer to such a request has ended with `Z ok` and status 200, the proxy keeps it under its key, in
  the one copy it already has. When the kept answers together are larger than the room, the oldest are forgotten;
  forgetting touches no seat.
- K4. A request with `x-uplink-keep: SECONDS` whose key has a kept answer that ended less than SECONDS ago gets
  that answer: the same `H`, the same frames, `Z ok`, and no upstream request. Otherwise it is handled as any
  request (C1, C2).
- K5. Counters: `kept_answers`, `kept_bytes`, `answered_from_kept_total`.
- K6. The workload file may carry `"headers": {NAME: VALUE, ...}`: every request of the file is sent with them
  (the direct seats leave out names that start with `x-uplink-`). `workload.mjs --kind wave2` is `wave` with every
  seat's ten requests sent twice, the second time after the first ten, and the header `x-uplink-keep: 3600`.

## 19. Revision 2: one tick for all seats (off unless asked for)

Most of the processor time of a stream is the wake-up of a process for one small read. A seat that gets several
events in one read wakes up less often. The proxy can gather frames for a short time; that time is a delay, so it
is off by default and its effect is reported by itself, never inside the numbers of section 13.

- D1. `--tick-ms N` (default 0). With 0, rule B7 holds as it stands.
- D2. With N above 0 the proxy has one timer for all seats, with the period N. A frame that becomes ready is sent
  at the next tick, together with all other frames ready for that subscriber; no frame waits longer than N
  milliseconds for a subscriber whose connection can take it.
- D3. Everything else holds unchanged: the same bytes, the same frames, the same order (B5, B6), W1 to W3.

## 20. Revision 2: rulings on revision 1

Where revision 1 could be read in two ways, these decide. No sentence of sections 1 to 13 is changed.

- Q1 (section 2). `--socket tcp:PORT` puts the proxy on `127.0.0.1`, port PORT, in place of a Unix socket, for
  places that allow no Unix socket. PORT 0 is a free port. The proxy then prints `uplink tcp PORT` after
  `uplink ready`. The
  frames are the same on both.
- Q2 (section 2). Only a socket file at PATH is replaced, and only when nothing answers on it. Anything else at
  PATH is a usage error, and so is an option the proxy does not know.
- Q3 (F4). A response ended in the regular way when the upstream ended the stream itself and without a reset
  code. A stream that ends with a reset code other than 0, or whose session was lost, is `cut` (`connect` when no
  head had come), also when the HTTP library signalled an end first.
- Q4 (B3, B4, F4). A reset is an end of the body too: the bytes after the last complete event travel in one `B`
  frame before `Z cut`, and a carriage return that waited is judged as at the end of the body.
- Q5 (F3). A `B` frame without bytes means nothing. The proxy sends none.
- Q6 (B1). The status plays no part: a response with status 500 and `content-type: text/event-stream` is an
  event stream.
- Q7 (`H`). The lines of `H` are exactly the upstream's response headers, each once per value it sent. Their
  order is free.
- Q8 (section 3). The request head is bad when the empty line is missing, when a header line has no colon and
  space after its name, or when the path holds a space. An empty value is allowed. Two lines with the same name
  are both forwarded.
- Q9 (F5). The connection is closed as soon as the 5 bytes that announce a length above 64 MiB have come. A
  second `R`, or an `S`, before `Z` starts nothing upstream.
- Q10 (F2). An `X` that arrives while the seat waits for nothing is ignored.
- Q11 (F1). The upstream gets its host from the `--upstream` URL, never from the seat. A `content-length` is the
  proxy's own.
- Q12 (C3). `x-uplink-coalesce` is no part of the key. A request with `off` and one without do not share, in
  either order.
- Q13 (C2). A request that arrives after the response has ended starts a new upstream request, also while a slow
  subscriber still holds the ended response.
- Q14 (W3, F6). "Taken" means that the subscriber's connection has accepted the bytes from the proxy.
- Q15 (P3). GOAWAY bars new requests on that session. The requests in flight on it go on until the session ends;
  those that have not ended by then end with `cut`.
- Q16 (M2). `fail_after_events` of the mock is a true reset: the client sees a reset code other than 0 on the
  HTTP/2 port and a connection that ends inside the body on the HTTP/1.1 port.
- Q17 (scenarios U26 and U27). The 31 readers have all of the answer before the slow one reads again, and within
  one second after the upstream has sent its last byte. The proxy's memory grows by less than eight times the
  size of the answer.
- Q18 (section 13). A2 is also measured against direct seats on `node:http` (section 17), over TLS (section 16)
  and at a slower pace (`--gap-ms 20`). These are reported beside the lines of section 13, never in their place.
- Q19 (P1). Before the upstream has announced its limit of streams, requests wait for that announcement, never
  for another request.
- Q20 (M3). The mock also answers a line `stats` on its standard input with the same object, as one line on its
  standard output: a benchmark can ask it without opening a socket.
- Q21 (T1). Between two requests a seat lets its event loop turn once, in every mode: a `fetch` client that asks
  again in the very turn in which a body ended opens a second connection and keeps it.
- Q22 (section 3). A header value that the HTTP/2 library refuses to send makes the request bad (`Z bad`).
