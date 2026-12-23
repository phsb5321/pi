---
name: artifact-share
description: Shares the results of compiles, test builds and downloads between workspaces on one machine. Wrap a command with `ashare run` and it runs once; every later request for the same toolchain, command, inputs and options gets the stored result, verified by hash. Use when the same build step or download repeats in several workspaces or runs.
---

# artifact-share

A server must be running for the store (ask the operator, or start one: `artifact-share/ashare serve --store DIR`).
Its socket is `DIR/socket`. If no server answers, `ashare run` simply runs the command: nothing breaks.

Wrap a step that produces one file:

    artifact-share/ashare run --socket DIR/socket --workspace NAME \
        --toolchain-id cc --toolchain-version 13.2 --input-dir src/ --option opt=2 \
        --output build/unit.o -- cc -O2 -c src/unit.c -o {out}

- `{out}` is replaced by the path the command must write to (also in the variable `ASHARE_OUT`). The result
  appears at `--output`.
- Say everything that changes the result: the toolchain and its exact version, every option, and the inputs
  (`--input-dir DIR` hashes a folder; `--input-tree HEX` takes a hash you computed). What you leave out is not part
  of the key, and a result built with another value of it would be handed to you. Never guess a version.
- For a download: `--url URL` makes the URL the key; the command after `--` only says how to fetch it.
- `--mode copy` gives a private, writable copy; the default is a read-only hard link to the stored file.
- `--status FILE` appends one JSON line: `built`, `hit`, `waited` (another workspace was building it) or
  `standalone` (no store).
- Exit status: 0 with the artifact in place; the status of the command if it failed (nothing is stored then).
- Do not edit a linked result in place. Do not remove anything from the store by hand: `ashare sweep` removes what
  no workspace references or reads.
- The exact rules are in `SPEC.md`. `sh check.sh` runs all tests.
