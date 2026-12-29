#!/usr/bin/env bash
set -euo pipefail

fork_dir="${RUNNER_TEMP:?}/pi-fork-build"

case "${1:-}" in
  checkout)
    fork_ref="$2"
    # TypeScript 7.1.2 emits broken workspace imports under any .git* ancestor.
    # actions/checkout cannot place the checkout outside GITHUB_WORKSPACE.
    physical_temp="$(cd "$RUNNER_TEMP" && pwd -P)"
    case "$(LC_ALL=C tr '[:upper:]' '[:lower:]' <<< "$fork_dir:$physical_temp")" in
      */.git*)
        echo "Fork build path has a .git* ancestor: $fork_dir (runner temp resolves to $physical_temp)" >&2
        exit 1
        ;;
    esac
    mkdir "$fork_dir"
    git init --quiet "$fork_dir"
    git -C "$fork_dir" fetch --no-tags --depth=1 -- https://github.com/fitchmultz/pi.git "$fork_ref"
    git -C "$fork_dir" checkout --quiet --detach FETCH_HEAD
    test "$(git -C "$fork_dir" rev-parse HEAD)" = "$fork_ref"
    ;;
  stage-cache-inputs)
    # GitHub's file hashing only includes files inside GITHUB_WORKSPACE.
    cd "$fork_dir"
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
    echo "Usage: $0 checkout FORK_SHA | stage-cache-inputs" >&2
    exit 1
    ;;
esac
