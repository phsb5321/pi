---
name: sharing
description: Share work between agent seats on one machine with the tools bundled in Pi (`pi sharing ...`). Measure private and shared memory, reuse build results and downloads, run a read-only test command once for all seats, share identical model requests, share one upstream connection, and prove that a sharing change saves memory and CPU. Use when several seats repeat the same build, test or request, or when asked what a seat costs.
---

# sharing

Every tool here saves by sharing one copy or one run. None caps, pauses, locks out, evicts or ends a seat or a
process, and none signals another process: do not use them, or anything else, to stop or limit a seat. If a tool has
no server to talk to, the command simply does its own work.

Check first: `pi sharing doctor` (exit code 1 means a bundled tool is missing). Every tool prints its own usage.

## Measure (read-only)

    pi sharing meter snapshot --processes --format md
    pi sharing meter snapshot > before.json        # later: > after.json
    pi sharing meter compare before.json after.json

Reads `/proc` and `/sys`, writes nothing, prints numbers and labels only.

## Reuse a build result or a download

    pi sharing artifact run --socket STORE/socket --workspace NAME --toolchain-id cc --toolchain-version 13.2 \
        --input-dir src/ --option opt=2 --output build/unit.o -- cc -O2 -c src/unit.c -o {out}

Name everything that changes the result (toolchain and exact version, options, inputs); what you leave out is not
part of the key. Never guess a version. Without a server (`pi sharing artifact serve --store STORE`) the command just
runs. Do not edit a linked result in place.

## Run a read-only test command once for all seats

    pi sharing broker run -- python3 -m unittest tests.test_a
    pi sharing broker status

Only for commands that read the folder and write nothing into it. Anything else runs for you alone. Without a
daemon (`pi sharing broker daemon`) the command runs as usual.

## Share identical model requests

- In one Pi process this is built in: identical requests in flight share one upstream call. Nothing to do.
- Across processes, an operator runs `pi sharing req-cache --upstream http://HOST:PORT --port 8787` (an
  OpenAI-compatible HTTP proxy) or `pi sharing uplink --socket PATH --upstream URL` (one upstream connection for all
  seats). Use the address the operator gives you; do not start a second one beside it.

Requests share only when they are the same, credentials included: an answer never crosses to another account.

## Prove that a sharing change pays

    pi sharing trial design --seats 8 --pss-min-saving 0.10 --pss-expected-saving 0.20 --out design.json
    pi sharing trial sample --design design.json --block B --arm with --pids pids.txt --out trace.jsonl
    pi sharing trial analyze --design design.json --trace trace.jsonl --report report.md

`sample` only reads `/proc`. Report the verdict as it is: `accepted`, `rejected` or `undecided`, with its reasons.
Do not state a saving that a trial or a meter comparison has not shown.
