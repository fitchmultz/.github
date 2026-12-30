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
link_catchall=0
if LC_ALL=C awk '
  BEGIN { in_link = 0; found = 0 }
  /^Link[[:space:]]/ {
    in_link = 1
    rest = $0
    if (sub(/^Link[[:space:]]+[0-9]+[[:space:]]+\([^)]*\):/, "", rest) == 0) {
      sub(/^[^:]*:/, "", rest)
    }
    n = split(rest, tokens, /[[:space:]]+/)
    for (i = 1; i <= n; i++) {
      if (tokens[i] == "~.") {
        found = 1
        exit 0
      }
    }
    next
  }
  /^[[:space:]]/ {
    if (in_link) {
      n = split($0, tokens, /[[:space:]]+/)
      for (i = 1; i <= n; i++) {
        if (tokens[i] == "~.") {
          found = 1
          exit 0
        }
      }
    }
    next
  }
  { in_link = 0 }
  END { exit(found ? 0 : 1) }
' <<< "$domains"; then
  link_catchall=1
fi

atomic_replace() {
  local tmp="$1"
  local dest="$2"
  if sudo test -d "$dest" && ! sudo test -L "$dest"; then
    printf 'Refusing to replace directory: %s\n' "$dest" >&2
    exit 1
  fi
  if mv --version >/dev/null 2>&1; then
    sudo mv -fT -- "$tmp" "$dest"
  else
    if sudo test -L "$dest"; then
      sudo rm -f -- "$dest"
    fi
    sudo mv -f -- "$tmp" "$dest"
  fi
}

conf_dir="/etc/systemd/resolved.conf.d"
conf_file="${conf_dir}/ci-dns.conf"
tmp_conf=""
cleanup() {
  if [ -n "$tmp_conf" ]; then
    sudo rm -f -- "$tmp_conf" || true
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

sudo install -d -m 0755 "$conf_dir"
tmp_conf="$(sudo mktemp "${conf_dir}/ci-dns.conf.XXXXXX")"
{
  # Query serve-stale public resolvers (Cloudflare and Quad9) in parallel with the runner's link DNS.
  printf '[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n'
  if [ "$link_catchall" -eq 1 ]; then
    printf 'Domains=~.\n'
  fi
} | sudo tee -- "$tmp_conf" >/dev/null
sudo chmod -- 0644 "$tmp_conf"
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
