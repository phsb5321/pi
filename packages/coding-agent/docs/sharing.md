# Share Resources Between Seats

A machine that runs many agent seats pays for the same things many times: the same texts in memory, the same model request sent twice, the same test command, the same build step, one upstream connection per process. Pi ships a set of mechanisms that let seats share those things.

They all work by sharing one copy or one run. None of them caps, pauses, queues, locks out, evicts or ends a seat or a process, and none sends a signal to another process. When a mechanism cannot help, the caller does the work itself, as it would without the mechanism.

Two mechanisms are built into Pi. The others are bundled programs that you start yourself with `pi sharing`, and libraries.

No saving is promised on this page. Measure on your own machine with the [meter](#measure-what-seats-hold) and the [trial](#prove-that-a-sharing-change-pays).

## Built into Pi

### Identical model requests in flight

On by default. When two sessions of one Pi process send the same model request while the first is still in flight, Pi sends it once. Each caller gets its own response with the same status, headers and body bytes, streamed as they arrive.

- **What "the same" means.** The same method, URL, headers, request options and body, byte for byte. Every header is part of the comparison, so requests with different credentials, tenants or session ids never share an answer. Nothing is normalized.
- **Nothing is kept.** When the upstream call ends, it is forgotten. The next identical request is sent again.
- **Slow and late callers.** The answer in flight is held once, with a position per caller. A caller that reads slowly loses nothing and delays nobody. A caller that joins late gets the answer from its first byte.
- **Long answers.** An answer can be joined while its body is not longer than 8 MiB. A longer answer keeps streaming to the callers it has, which free its start as they read it, and a new identical request starts its own call.
- **Leaving.** A caller that aborts leaves alone. The upstream call is aborted only when its last caller has left.
- **What is not shared.** Requests without a body, requests whose body is a stream, a form or a blob, WebSocket transports, and answers that have no body. They go to the network as before. So do the requests of APIs that do not send through a `fetch` they are given: Amazon Bedrock, and an API that an extension defines under a name of its own.
- **Scope.** One process. It matters most where one process holds many sessions, such as a shared host. To share across processes, use [req-cache](#share-model-requests-across-processes) or [uplink](#share-one-upstream-connection).
- **Cost.** One hash of each request body, one copy of an answer in flight until its callers have read it, and one more stream between the network and each caller.

Callers that send the same request at the same moment get the same answer, also for requests that are not deterministic. Set `PI_SHARED_FETCH=0` to turn this off for a process.

### One copy of long texts

Off unless you turn it on. It is meant for a process that holds many sessions, such as a shared host. Sessions of one process hold many equal texts: tool descriptions, prompt sections, files that several sessions read. With the text arena on, every string of 512 bytes or more in a session's messages is kept once per process, and every session that holds it points to that one copy.

- The texts do not change: only which copy a message points to. Transcripts, requests and session files are byte for byte what they were.
- A message that leaves the context (a compaction, another branch) lets go of its texts at the next request, and a session lets go of everything when it ends. A text is dropped when its last holder lets go.
- Each text is hashed once, when its message is first seen, and costs a small table entry per session that holds it. For texts that no other session holds, that entry is overhead.

| Setting | Effect |
|---|---|
| `PI_SHARED_TEXT_ARENA=1` | On, in any Pi process |
| `PI_SHARED_HOST_PACKAGE` set | On. The variable marks a shared-host process; `pi shared-host` does not set it, so set it in the environment the host starts with |
| `PI_SHARED_TEXT_ARENA=0` | Off, also where `PI_SHARED_HOST_PACKAGE` is set |

## Bundled tools

`pi sharing <command>` starts a bundled program with the rest of the command line as it is, on your terminal, and ends with the program's exit code. Nothing goes through a shell. Every program prints its own usage.

```sh
pi sharing doctor [--json]
pi sharing help
```

`doctor` reports the Node version, whether Python is available, where the bundled tools are and whether they are all there, and the sharing variables of the environment. Its exit code is `1` only when a bundled tool is missing.

The Python tools need Python 3.12 and run with `python3 -I`, so they ignore `PYTHON*` variables and the user's site directory. Set `PI_SHARING_PYTHON` to use another interpreter. The Node tools run on the Node that runs Pi. All tools are written for Linux.

| Command | Program | What it shares |
|---|---|---|
| `pi sharing meter ...` | `shared_meter.py` | Nothing: it measures |
| `pi sharing artifact ...` | `ashare` | Build results and downloads |
| `pi sharing broker daemon ...` | `cmdbd.py` | Runs of read-only test commands |
| `pi sharing broker ...` | `cmdb.py` | The client of that daemon |
| `pi sharing req-cache ...` | `req_cache.py` | Model requests, across processes |
| `pi sharing uplink ...` | `uplink.mjs` | The upstream connection, across processes |
| `pi sharing uplink seat ...`, `uplink mock ...` | `seat.mjs`, `mock_upstream.mjs` | A simulated seat and an upstream to try `uplink` against |
| `pi sharing boot dir ROOT TREE...` | `cache_dir.py` | Compiled code, through Node's compile cache |
| `pi sharing trial ...` | `sharing-trial.py` | Nothing: it tests a sharing change |

Daemons and proxies stay in the foreground: run them under your service manager. `pi sharing` passes `SIGTERM` on to the program, and `SIGINT` unless the terminal has already delivered it.

### Measure what seats hold

```sh
pi sharing meter snapshot --processes --format md
pi sharing meter snapshot > before.json
pi sharing meter compare before.json after.json
```

A read-only meter. It reads `/proc` and `/sys` and prints, per process, how much memory is private and how much is shared, summed by command, pane, session, workspace and cgroup, with the CPU time between two samples. It prints numbers, classes and labels, never file contents.

### Reuse build results

```sh
pi sharing artifact serve --store STORE
pi sharing artifact run --socket STORE/socket --workspace NAME --toolchain-id cc --toolchain-version 13.2 \
    --input-dir src/ --option opt=2 --output build/unit.o -- cc -O2 -c src/unit.c -o {out}
```

One store of build results and downloads for many workspaces. The first workspace that asks for an action builds it; the others wait for that build and get its result, verified by hash. The key is the toolchain and its version, the command or URL, the hash of the inputs and the options you name. What you leave out is not part of the key. Without a server the command just runs.

### Run a test command once

```sh
pi sharing broker daemon
pi sharing broker run -- python3 -m unittest tests.test_a
pi sharing broker status
```

Seats that run the same read-only test command in the same folder at the same moment cause one run and all get its output and exit status. A result is served again while no file in the folder changed, for a limited time. Commands that are not on the read-only list run for their caller alone. Without a daemon every call runs its command.

### Share model requests across processes

```sh
pi sharing req-cache --upstream http://HOST:PORT --port 8787
```

A local HTTP/1.1 proxy in front of one OpenAI-compatible upstream. Identical requests share one upstream call while it runs, and a finished answer to a deterministic request is served again until its time to live ends. Point a client's base URL at `http://127.0.0.1:8787`. Stored answers are held in memory up to `--max-store-bytes`, oldest forgotten first; a request whose answer is not stored is sent upstream.

### Share one upstream connection

```sh
pi sharing uplink --socket PATH --upstream URL
```

One proxy on a Unix socket holds the HTTP/2 connection to the upstream for all seats, cuts each streamed answer into events once and shares identical requests in flight. Seats speak a small frame protocol to it; `uplink/client.mjs` among the bundled tools is that side as a library. Pi itself does not use `uplink`.

### Share compiled code

```sh
NODE_COMPILE_CACHE="$(pi sharing boot dir ROOT TREE)" node program.mjs
```

Prints a directory under `ROOT` whose name depends on the content of every file in the trees. Processes that run the same code share one Node compile cache, and code that changed never meets the cache of the code it was before. Nothing is created: Node makes the directory. `shared-boot/preload.mjs` does the same from inside a process, with `node --import`.

### Prove that a sharing change pays

```sh
pi sharing trial design --seats 8 --pss-min-saving 0.10 --pss-expected-saving 0.20 --out design.json
pi sharing trial sample --design design.json --block B --arm with --pids pids.txt --out trace.jsonl
pi sharing trial analyze --design design.json --trace trace.jsonl --report report.md
```

Designs a paired trial with and without a sharing change, samples memory and CPU time of the listed processes from `/proc`, and answers `accepted`, `rejected` or `undecided`. `validate` needs a settings file, which is not bundled: pass one with `--settings FILE`.

## Libraries

The TypeScript modules are importable from `@earendil-works/pi-coding-agent/sharing/<module>`:

| Module | What it is |
|---|---|
| `fetch-coalesce` | `createCoalescingFetch(fetch)`: the in-flight sharing above, for any `fetch` |
| `text-arena` | `internSessionText`, `releaseSessionText`: the text arena above |
| `context-arena` | `ContextArena`, `SessionBlocks`, `DiskStore`: one copy of every text block, in memory or on disk |
| `prefix-cache` | `PrefixCache`: serializes and counts the unchanged start of a conversation once. Pi does not use it |
| `shared-boot` | `cacheDir(root, trees)`: the directory of `pi sharing boot dir` |
| `asset-paths` | Where the bundled tools are |

A module imported this way is separate from the copy inside the `pi` program: requests and texts meet only within one copy.

## Privacy and trust boundaries

- **In-flight sharing and the text arena** stay inside one process. No request, answer or text leaves it, and nothing is written to disk. Two requests share an answer only when every byte of them is the same, credentials included.
- **`req-cache`** listens on the loopback address and trusts it: any local process can use the proxy, read its counters or start a new generation. It speaks plain HTTP to the upstream. Requests of different tenants never share, because every header outside its short ignore list is part of the key. It does not log keys, header values or bodies.
- **`uplink`** makes its socket file with mode 600. Whoever can open the socket can use the upstream with the keys the seats send. With `--socket tcp:PORT` it listens on the loopback address and has no file mode to guard it.
- **`broker`** trusts its read-only list. A listed command that writes into its folder is still shared by callers that arrive together. A shared command sees no environment variable outside its list and reads no standard input.
- **`artifact`** hands a result to every workspace that asks for the same key. What you leave out of the key is shared across the difference. Results are verified by size and hash before use.
- **`meter` and `trial sample`** read `/proc` of the processes they are allowed to read. They print numbers and labels.

## Environment variables

| Variable | Read by | Meaning |
|---|---|---|
| `PI_SHARED_FETCH` | Pi | `0`, `false` or `no` turns in-flight sharing off |
| `PI_SHARED_TEXT_ARENA` | Pi | `1`, `true` or `yes` turns the text arena on; `0`, `false` or `no` turns it off where `PI_SHARED_HOST_PACKAGE` is set |
| `PI_SHARED_HOST_PACKAGE` | Pi | Marks a shared-host process when set; turns the text arena on |
| `PI_SHARING_PYTHON` | `pi sharing` | The Python interpreter for the bundled tools; default `python3` |
| `CMDB_SOCKET` | `broker` | The socket of the daemon |
| `SHARED_BOOT_CACHE_ROOT`, `SHARED_BOOT_TREES`, `SHARED_BOOT_KEY` | `preload.mjs` | Where the keyed compile caches are, which trees hold the code, and whether the key is file state (`stat`) or content |

See also [Environment Variables](environment-variables.md) and the [Command Line](cli.md) reference.
