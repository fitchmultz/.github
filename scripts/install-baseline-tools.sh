#!/usr/bin/env bash
set -euo pipefail

os="$(uname -s)"
if [[ "$os" != Linux ]]; then
  printf 'install-baseline-tools.sh requires Linux (found %s); run it on a Linux runner.\n' "$os" >&2
  exit 1
fi

arch="$(uname -m)"
case "$arch" in
  x86_64|amd64)
    shellcheck_arch=x86_64
    shellcheck_sha=28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754
    actionlint_arch=amd64
    actionlint_sha=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
    ruff_arch=x86_64
    ruff_sha=eb8f0373b712c82e328f85665d1db98ca3442c7e3a7bf6ba64bc9cbaaf94d5d5
    ty_sha=de0fbbcdecc1de7c6afc6f27719e342786113836ee1dc493c998b5a311e95e2e
    ;;
  aarch64|arm64)
    shellcheck_arch=aarch64
    shellcheck_sha=ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491
    actionlint_arch=arm64
    actionlint_sha=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
    ruff_arch=aarch64
    ruff_sha=331d7d3e4a1c2f2faf54336f796c5b77f31befd57fab370b9eeec02b29c46e19
    ty_sha=c36bc9968dcc9dd8788bd220eef0b3d988e9e160cb4326ef43fb2796466eddd2
    ;;
  *)
    printf 'Unsupported Linux architecture: %s\n' "$arch" >&2
    exit 1
    ;;
esac

if [[ -z "${RUNNER_TEMP:-}" || "$RUNNER_TEMP" != /* || "$RUNNER_TEMP" == *$'\n'* || ! -d "$RUNNER_TEMP" ]]; then
  printf 'RUNNER_TEMP must be an existing absolute directory without newlines\n' >&2
  exit 1
fi

validate_output_file() {
  local name="$1"
  local path="$2"
  local parent
  if [[ -z "$path" || "$path" != /* || "$path" == *$'\n'* ]]; then
    printf '%s must be an absolute path without newlines\n' "$name" >&2
    exit 1
  fi
  if [[ -d "$path" ]]; then
    printf '%s must not be a directory: %s\n' "$name" "$path" >&2
    exit 1
  fi
  if [[ -e "$path" ]]; then
    if [[ ! -w "$path" ]]; then
      printf '%s is not writable: %s\n' "$name" "$path" >&2
      exit 1
    fi
  else
    parent="$(dirname -- "$path")"
    if [[ ! -d "$parent" || ! -w "$parent" ]]; then
      printf '%s parent directory is not writable: %s\n' "$name" "$parent" >&2
      exit 1
    fi
  fi
}

validate_output_file GITHUB_ENV "${GITHUB_ENV:-}"
validate_output_file GITHUB_PATH "${GITHUB_PATH:-}"

directory="$(mktemp -d "${RUNNER_TEMP%/}/baseline.XXXXXXXX")"
download=
cleanup() {
  trap - EXIT INT TERM HUP
  if [[ -n "$download" ]]; then
    kill "$download" 2>/dev/null || true
    wait "$download" 2>/dev/null || true
  fi
  CDPATH='' cd -- "${RUNNER_TEMP}" 2>/dev/null || CDPATH='' cd / || true
  rm -rf -- "$directory"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
CDPATH='' cd -- "$directory"
if [[ "$PWD" == *$'\n'* ]]; then
  printf 'Working directory must not contain newlines\n' >&2
  exit 1
fi
mkdir bin
reuse() {
  local name="$1" version="$2" executable reported
  executable="$(type -P "$name")" || return 1
  [[ "$executable" == /* ]] || return 1
  reported="$("$executable" --version 2>/dev/null)" || return 1
  case "$name" in
    shellcheck) [[ $'\n'"$reported"$'\n' == *$'\n'"version: $version"$'\n'* ]] || return 1 ;;
    actionlint) [[ "${reported%%$'\n'*}" == "$version" ]] || return 1 ;;
    ruff|ty) [[ "$reported" == "$name $version" || "$reported" == "$name $version "* ]] || return 1 ;;
  esac
  ln -s -- "$executable" "bin/$name" || return 1
  printf 'Using %s %s from %s\n' "$name" "$version" "$executable"
}

fetch() {
  local wait_rc=0
  curl -fsSL \
    --proto '=https' \
    --proto-redir '=https' \
    --tlsv1.2 \
    --connect-timeout 30 \
    --max-time 120 \
    --retry 3 \
    --retry-delay 2 \
    -o "$1" \
    -- "$2" &
  download=$!
  wait "$download" || wait_rc=$?
  download=
  if [ "$wait_rc" -ne 0 ]; then
    return "$wait_rc"
  fi
  printf '%s  %s\n' "$3" "$1" | sha256sum -c -
  tar -xf "$1" --no-same-owner -- "$4"
  mv -- "$4" bin/
  rm -- "$1"
}

# SC2337 requires ShellCheck 0.12 or newer.
shellcheck_version=0.12.0
actionlint_version=1.7.12
ruff_version=0.17.8
reuse shellcheck "$shellcheck_version" || fetch shellcheck.tar.xz \
  "https://github.com/koalaman/shellcheck/releases/download/v${shellcheck_version}/shellcheck-v${shellcheck_version}.linux.${shellcheck_arch}.tar.xz" \
  "$shellcheck_sha" "shellcheck-v${shellcheck_version}/shellcheck"
reuse actionlint "$actionlint_version" || fetch actionlint.tar.gz \
  "https://github.com/rhysd/actionlint/releases/download/v${actionlint_version}/actionlint_${actionlint_version}_linux_${actionlint_arch}.tar.gz" \
  "$actionlint_sha" actionlint
reuse ruff "$ruff_version" || fetch ruff.tar.gz \
  "https://github.com/astral-sh/ruff/releases/download/${ruff_version}/ruff-${ruff_arch}-unknown-linux-gnu.tar.gz" \
  "$ruff_sha" "ruff-${ruff_arch}-unknown-linux-gnu/ruff"
# Only Automation CI type-checks this repository's stdlib helpers.
if [[ "${1:-}" == --with-ty ]]; then
  ty_version=1.5.0
  ty_target="${ruff_arch}-unknown-linux-gnu"
  reuse ty "$ty_version" || fetch ty.tar.gz \
    "https://github.com/astral-sh/ty/releases/download/${ty_version}/ty-${ty_target}.tar.gz" \
    "$ty_sha" "ty-${ty_target}/ty"
  printf 'TY=%s/bin/ty\n' "$PWD" >> "$GITHUB_ENV"
fi
printf 'SHELLCHECK=%s/bin/shellcheck\nACTIONLINT=%s/bin/actionlint\nRUFF=%s/bin/ruff\n' \
  "$PWD" "$PWD" "$PWD" >> "$GITHUB_ENV"
echo "$PWD/bin" >> "$GITHUB_PATH"
# Later steps use these binaries until the runner clears RUNNER_TEMP.
trap - EXIT INT TERM HUP
