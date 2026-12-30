#!/usr/bin/env bash
set -euo pipefail

if ! command -v systemctl >/dev/null 2>&1 || ! systemctl is-active --quiet systemd-resolved; then
  exit 0
fi

if ! command -v resolvectl >/dev/null 2>&1; then
  printf 'resolvectl is required when systemd-resolved is active\n' >&2
  exit 1
fi

domains="$(resolvectl domain)"
link_catchall="$(LC_ALL=C awk '
  BEGIN { in_link = 0; found = 0 }
  {
    if (/^Link[[:space:]]/) {
      in_link = 1
      text = $0
      if (sub(/^Link[[:space:]]+[0-9]+[[:space:]]+\([^)]*\):/, "", text) == 0) {
        sub(/^[^:]*:/, "", text)
      }
    } else if (/^[[:space:]]/) {
      if (!in_link) next
      text = $0
    } else {
      in_link = 0
      next
    }
    n = split(text, tokens, /[[:space:]]+/)
    for (i = 1; i <= n; i++) {
      if (tokens[i] == "~.") {
        found = 1
        exit 0
      }
    }
  }
  END { print (found ? 1 : 0) }
' <<< "$domains")"

atomic_replace() {
  local tmp="$1"
  local dest="$2"
  if run_child sudo test -d "$dest" && ! run_child sudo test -L "$dest"; then
    printf 'Refusing to replace directory: %s\n' "$dest" >&2
    exit 1
  fi
  run_child sudo mv -fT -- "$tmp" "$dest"
}

conf_dir="/etc/systemd/resolved.conf.d"
conf_file="${conf_dir}/ci-dns.conf"
tmp_conf=""
child_pid=""
defer_signal=0
pending_signal=0
cleanup() {
  trap - EXIT INT TERM HUP
  if [[ -n "$child_pid" ]]; then
    kill "$child_pid" 2>/dev/null || true
    wait "$child_pid" 2>/dev/null || true
  fi
  if [[ -n "$tmp_conf" ]]; then
    sudo rm -f -- "$tmp_conf" || true
  fi
}
on_signal() {
  if (( defer_signal )); then
    pending_signal="$1"
  else
    exit "$1"
  fi
}
trap cleanup EXIT
trap 'on_signal 129' HUP
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

run_child() {
  local status=0
  defer_signal=1
  "$@" <&0 &
  child_pid=$!
  defer_signal=0
  if (( pending_signal )); then exit "$pending_signal"; fi
  wait "$child_pid" || status=$?
  child_pid=""
  return "$status"
}

run_child sudo install -d -m 0755 "$conf_dir"
# Record the filename before servicing a signal, so cleanup can remove it.
temp_status=0
defer_signal=1
tmp_conf="$(sudo mktemp "${conf_dir}/ci-dns.conf.XXXXXX")" || temp_status=$?
defer_signal=0
if (( pending_signal )); then exit "$pending_signal"; fi
if (( temp_status )); then exit "$temp_status"; fi
# Query serve-stale public resolvers (Cloudflare and Quad9) in parallel with the runner's link DNS.
config=$'[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9'
if [ "$link_catchall" -eq 1 ]; then
  config+=$'\nDomains=~.'
fi
run_child sudo tee -- "$tmp_conf" >/dev/null <<< "$config"
run_child sudo chmod -- 0644 "$tmp_conf"
atomic_replace "$tmp_conf" "$conf_file"
tmp_conf=""
trap - EXIT INT TERM HUP

sudo systemctl restart systemd-resolved
sudo resolvectl flush-caches || true

if [ "$#" -gt 0 ]; then
  resolvectl query -- "$@"
else
  resolvectl query archive.ubuntu.com security.ubuntu.com
fi
