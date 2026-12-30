#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 checkout FORK_SHA | stage-cache-inputs" >&2
  exit 1
}

is_commit_sha() {
  local LC_ALL=C
  [[ "$1" =~ ^[a-f0-9]{40}$ ]]
}

fork_dir="${RUNNER_TEMP:?}/pi-fork-build"

case "${1:-}" in
  checkout)
    if [ "$#" -ne 2 ] || ! is_commit_sha "$2"; then
      usage
    fi
    fork_ref="$2"
    # TypeScript 7.1.2 emits broken workspace imports under any .git* ancestor.
    # actions/checkout cannot place the checkout outside GITHUB_WORKSPACE.
    physical_temp="$(CDPATH='' cd -- "$RUNNER_TEMP" && pwd -P)"
    lower_paths="$(LC_ALL=C tr '[:upper:]' '[:lower:]' <<< "$fork_dir:$physical_temp")"
    case "$lower_paths" in
      */.git*)
        echo "Fork build path has a .git* ancestor: $fork_dir (runner temp resolves to $physical_temp)" >&2
        exit 1
        ;;
    esac
    cleanup_fork_dir() {
      rm -rf -- "$fork_dir"
    }
    mkdir -- "$fork_dir"
    trap cleanup_fork_dir EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
    git init --quiet "$fork_dir"
    git -C "$fork_dir" fetch --no-tags --depth=1 -- https://github.com/fitchmultz/pi.git "$fork_ref"
    git -C "$fork_dir" checkout --quiet --detach FETCH_HEAD
    resolved_head="$(git -C "$fork_dir" rev-parse HEAD)"
    if [ "$resolved_head" != "$fork_ref" ]; then
      printf 'Expected fork commit %s, got %s\n' "$fork_ref" "$resolved_head" >&2
      exit 1
    fi
    trap - EXIT HUP INT TERM
    ;;
  stage-cache-inputs)
    if [ "$#" -ne 1 ]; then
      usage
    fi
    # GitHub's file hashing only includes files inside GITHUB_WORKSPACE.
    CDPATH='' cd -- "$fork_dir"
    cache_inputs="${GITHUB_WORKSPACE:?}/.pi-fork-cache-inputs"
    rm -rf -- "$cache_inputs"
    mkdir -p "$cache_inputs/model-data"
    cp package-lock.json "$cache_inputs/"
    snapshot=packages/ai/catalog/sources.snapshot.json.br
    if [[ -f "$snapshot" ]]; then cp "$snapshot" "$cache_inputs/"; fi
    for file in packages/ai/src/providers/data/*.json; do
      if [[ -f "$file" ]]; then cp "$file" "$cache_inputs/model-data/"; fi
    done
    ;;
  *)
    usage
    ;;
esac
