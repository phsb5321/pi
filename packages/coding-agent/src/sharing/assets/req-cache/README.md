# req-cache: one answer for identical requests, many clients

## What it does
A local HTTP/1.1 proxy for an OpenAI-compatible upstream. Requests that are the same share one upstream call while it runs, and a finished answer to a deterministic request (`temperature` 0 or a whole-number `seed`) is served again until its TTL, a new generation or the client's `Cache-Control` says otherwise. "The same" means: the method, the target, every header outside a short ignore list, and the body as JSON value (key order and white space do not matter; numbers count as written; unknown fields count). Requests of different tenants never share, because every header that is not on the ignore list splits them. A stream is replayed byte for byte to every reader, and a reader that leaves does not stop the others.

Nothing is saved by refusing, delaying or ending anything: there is no limit on clients or calls, what cannot be shared is passed through, and the code signals no process. The proxy holds one copy of an answer, whatever the number of readers.

Files in `req-cache/`: `req_cache.py` (the proxy), `req_cache_key.py` (the key), `req_cache_client.py` (a client library that goes to the upstream directly when the proxy is down), `mock_upstream.py` and `bench.py` (test double and measurement). Cases and suites are in `tests/`.

## Install, check, remove
Needs Linux and `python3` 3.12. Nothing is installed: copy the folder; `sh check.sh` runs every test offline and ends with `CHECK: ok`.

    python3 req-cache/req_cache.py --upstream http://HOST:PORT --port 8787 --ttl 300

Then give an OpenAI-compatible client `http://127.0.0.1:8787` as its base URL. `GET /_req_cache/stats` shows the counters; `POST /_req_cache/invalidate` starts a new generation. To remove it, stop the process and delete the folder.

## What was measured
`RESULT.json` holds every number with its unit, sample size and kind.

- Bench: 32 client processes, 640 requests, half of them duplicates, a mock upstream that waits 200 ms. Upstream calls 640 to 320 (50% fewer); upstream connections 32 to 32; no answer differs from the upstream's. CPU of all processes 11.5 s to 10.9 s (-5.21%): the proxy itself 0.73 s, the mock upstream 0.86 s to 0.51 s, the rest is the clients. Wall time 5.6 s to 4.2 s on a machine with a load average of 82.36. All 34 processes together peak at 826 MiB.
- Randomized suites: 500 of 500 requests answered byte for byte as the upstream answers; 500 of 500 header cases without an answer that crosses tenants; 300 of 300 stream cases with arbitrary chunk boundaries, several readers and one that leaves; 300 of 300 cases in which a changed field, header or target, the TTL, the generation or `max-age` causes a fresh call.
- Key comparison on synthetic prompts (4000 requests of 32 seats that write JSON in different ways): a hash of the bytes finds 72.6% of the requests already seen, the normalized key 87.6%, of 90.7% that mean the same as an earlier one. Of 11 hard pairs that do not mean the same, both merge none; a quick normalizer that parses and re-dumps merges 4.
- No live model was called: every number comes from the mock upstream or from computation.

## What it does not do
- It does not speak TLS: the upstream address is `http://`.
- It also shares a running call between identical requests that are not deterministic: two clients that ask the same thing at the same moment get the same sample. `--coalesce deterministic` turns that off.
- Stored answers live in memory, up to `--max-store-bytes`; the oldest are forgotten first, and a restart forgets all.
- It trusts loopback: any local process can read the counters or start a new generation. Keys, header values and bodies are never logged.
- CPU on the machine does not fall by itself: the proxy adds its own work and saves the upstream's. The numbers above say how much.
- No test names the standard credential header, because a guard of the build machine refuses test code that does. The rule that covers it is tested with made-up tenant headers: every header outside the ignore list splits requests, and the ignore list is checked.
