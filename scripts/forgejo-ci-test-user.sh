#!/usr/bin/env bash
# Run inside the ordinary test account, never with root's inaccessible PATH.
set -euo pipefail
sanitize_path() {
  local item result="" seen=":"
  local -a dirs
  IFS=: read -r -a dirs <<< "$1"
  for item in "${dirs[@]}"; do
    [[ "$item" == /* && -d "$item" && -x "$item" ]] || continue
    [[ "$seen" != *":$item:"* ]] || continue
    result="${result:+$result:}$item"
    seen="$seen$item:"
  done
  [[ -n "$result" ]] || { echo 'No accessible absolute PATH entries' >&2; return 1; }
  printf '%s\n' "$result"
}
if [[ "${1:-}" == "--sanitize-path" && $# == 2 ]]; then
  sanitize_path "$2"
  exit
fi
[[ "$#" == 2 && "$(id -u)" != 0 ]] || { echo 'Expected an ordinary test user and pinned Rust channel' >&2; exit 1; }
phase="$1"
channel="$2"
[[ "$channel" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'Invalid pinned Rust channel' >&2; exit 1; }
case "$phase" in install | test) ;; *) echo 'Unsupported test phase' >&2; exit 1 ;; esac
export PATH="$(sanitize_path "$PATH")"
# Build and test under the same UID and explicitly owned toolchain homes.
export CARGO_HOME="$HOME/.cargo" RUSTUP_HOME="$HOME/.rustup"
if [[ "$phase" == install ]]; then
  curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "$channel" --no-modify-path
fi
export PATH="$(sanitize_path "$CARGO_HOME/bin:$PATH")"
for tool in node npm cargo rustc; do command -v "$tool" >/dev/null; done
rustc --version | grep -F "rustc $channel "
node --input-type=module -e 'import {spawnSync} from "node:child_process"; const r=spawnSync("pi-ci-command-that-does-not-exist-560",[]); if(r.error?.code!=="ENOENT") throw new Error("Test user PATH does not have ENOENT semantics: "+r.error?.code)'
case "$phase" in
  install) npm run build:daemon --workspace packages/env ;;
  test)
    command -v tini >/dev/null
    exec tini -s -- npm test ;;
esac
