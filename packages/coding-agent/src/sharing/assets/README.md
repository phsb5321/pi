# Bundled sharing tools

Programs that let many agent seats on one machine share what they would otherwise each hold or compute: memory,
upstream connections, build results, test runs, compiled code. Every one of them works by sharing alone: none caps,
pauses, locks out, evicts or ends a seat or a process, and none sends a signal to another process. When a tool
cannot help, the caller does the work itself, as it would without the tool.

`pi sharing <command>` starts them (`pi sharing help`); `pi sharing doctor` checks that they are all here. The
operator guide is `docs/sharing.md` of the package; `SKILL.md` in this folder is the short version for an agent.

| Folder or file | What it is | Source stream | Command |
|---|---|---|---|
| `shared_meter/` | A read-only meter: private and shared memory and CPU time per process, summed by command, pane, session, workspace and cgroup; compares two snapshots | delivery-metrics | `pi sharing meter` |
| `artifact-share/` | One store of build results and downloads for many workspaces, verified by hash (`SPEC.md`, `SKILL.md`) | ai-finops | `pi sharing artifact` |
| `cmd-broker/` | A daemon that runs the same read-only test command once for all callers in a folder | developer-productivity | `pi sharing broker` |
| `req-cache/` | A local HTTP proxy that shares identical model requests in flight and serves finished deterministic answers again (`README.md`) | model-evaluation | `pi sharing req-cache` |
| `shared-boot/` | A Node compile cache directory keyed by the content of the code: `cache_dir.py` names it, `preload.mjs` turns it on from inside a process | playbook-data | `pi sharing boot dir` |
| `uplink/` | One proxy on a Unix socket that holds the upstream HTTP/2 connection for all seats and shares identical requests in flight (`CONTRACT.md`) | local-inference | `pi sharing uplink` |
| `sharing-trial.py` | Designs a paired trial of a sharing change, samples it and answers `accepted`, `rejected` or `undecided` | ai-research-evaluation | `pi sharing trial` |

Two more mechanisms of the same family are TypeScript libraries next to this folder, not programs: the text arena
(`context-arena.ts`, from context-engineering) and the prefix cache (`prefix-cache.ts`, from prompt-engineering).

## What is here and what is not

- The programs are copies of the streams' exports, unchanged. Python tools need Python 3.12 and its standard
  library; Node tools need Node 22 and nothing else. All of them are written for Linux.
- Tests, benchmarks, case files and measurement results of the streams are not bundled. Where a bundled text names
  `check.sh`, a test folder or a results file, that file is not part of this package.
- `sharing-trial.py validate` reads a settings file that is not bundled: pass one with `--settings FILE`.
- `uplink/client.mjs` is a library for a seat that speaks the frame protocol, not a command.
