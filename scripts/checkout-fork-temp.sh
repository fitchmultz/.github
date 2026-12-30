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

if [[ -z "${RUNNER_TEMP:-}" || "$RUNNER_TEMP" == *$'\n'* || ! -d "$RUNNER_TEMP" ]]; then
  printf 'RUNNER_TEMP must be an existing directory without newlines\n' >&2
  exit 1
fi
if [[ -z "${GITHUB_WORKSPACE:-}" || "$GITHUB_WORKSPACE" != /* || "$GITHUB_WORKSPACE" == *$'\n'* || ! -d "$GITHUB_WORKSPACE" ]]; then
  printf 'GITHUB_WORKSPACE must be an existing absolute directory without newlines\n' >&2
  exit 1
fi

fork_dir="${RUNNER_TEMP}/pi-fork-build"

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
    created=0
    git_pid=""
    defer_signal=0
    pending_signal=0
    cleanup_fork_dir() {
      trap - EXIT INT TERM HUP
      if [[ -n "$git_pid" ]]; then
        kill -- "-$git_pid" 2>/dev/null || true
        wait "$git_pid" 2>/dev/null || true
      fi
      if (( created )); then
        rm -rf -- "$fork_dir"
      fi
    }
    on_signal() {
      if (( defer_signal )); then
        pending_signal="$1"
      else
        exit "$1"
      fi
    }
    trap cleanup_fork_dir EXIT
    trap 'on_signal 129' HUP
    trap 'on_signal 130' INT
    trap 'on_signal 143' TERM
    # Finish recording ownership before exiting. A failed mkdir must leave existing paths alone.
    mkdir_status=0
    defer_signal=1
    if mkdir -- "$fork_dir"; then
      created=1
    else
      mkdir_status=$?
    fi
    defer_signal=0
    if (( pending_signal )); then exit "$pending_signal"; fi
    if (( mkdir_status )); then exit "$mkdir_status"; fi

    # Give each Git job its own process group so cleanup can also stop remote helpers.
    set -m
    run_git() {
      local status=0
      defer_signal=1
      git "$@" &
      git_pid=$!
      defer_signal=0
      if (( pending_signal )); then exit "$pending_signal"; fi
      wait "$git_pid" || status=$?
      git_pid=""
      return "$status"
    }
    run_git init --quiet "$fork_dir"
    run_git -C "$fork_dir" fetch --no-tags --depth=1 -- https://github.com/fitchmultz/pi.git "$fork_ref"
    run_git -C "$fork_dir" checkout --quiet --detach FETCH_HEAD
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
    cache_inputs="${GITHUB_WORKSPACE}/.pi-fork-cache-inputs"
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
