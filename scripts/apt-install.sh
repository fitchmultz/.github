#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "Usage: $0 <package>..." >&2
  exit 1
fi

systemd_root="${PI_APT_SYSTEMD_ROOT:-/run/systemd/system}"
lock_root="${PI_APT_LOCK_ROOT:-}"
lock_root="${lock_root%/}"

all_packages_installed() {
  local LC_ALL=C pkg output line seen=0
  for pkg in "$@"; do
    if [[ ! "$pkg" =~ ^[a-z0-9][a-z0-9+.-]+$ || "$pkg" == *.deb ]]; then
      return 1
    fi
  done
  if ! output="$(dpkg-query -W -f='${Status}\n' -- "$@" 2>/dev/null)"; then
    return 1
  fi
  while IFS= read -r line; do
    seen=1
    if [ "$line" != "install ok installed" ]; then
      return 1
    fi
  done <<< "$output"
  [ "$seen" -eq 1 ]
}

is_ascii_codename() {
  local LC_ALL=C
  [[ "$1" =~ ^[a-z]+$ ]]
}

atomic_replace() {
  local tmp="$1"
  local dest="$2"
  if run_child sudo test -d "$dest" && ! run_child sudo test -L "$dest"; then
    printf 'Refusing to replace directory: %s\n' "$dest" >&2
    exit 1
  fi
  run_child sudo mv -fT -- "$tmp" "$dest"
}

if [ -z "$lock_root" ] && command -v dpkg-query >/dev/null 2>&1 && all_packages_installed "$@"; then
  echo "All requested APT packages are already installed: $*"
  exit 0
fi

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
tmp_sources=""
child_pid=""
defer_signal=0
pending_signal=0
cleanup() {
  trap - EXIT INT TERM HUP
  if [[ -n "$child_pid" ]]; then
    kill "$child_pid" 2>/dev/null || true
    wait "$child_pid" 2>/dev/null || true
  fi
  if [[ -n "$tmp_sources" ]]; then
    sudo rm -f -- "$tmp_sources" || true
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

if [ -d "$systemd_root" ] && command -v systemctl >/dev/null 2>&1; then
  run_child sudo systemctl stop apt-daily.timer apt-daily-upgrade.timer || true
  if command -v systemd-run >/dev/null 2>&1; then
    run_child sudo systemd-run --property="After=apt-daily.service apt-daily-upgrade.service" --wait /bin/true
  fi
fi

# Wait in the kernel (F_SETLKW F_WRLCK, matching Debian/apt apt-pkg/contrib/fileutl.cc GetLock)
# for any active apt or dpkg process to release all locks; step timeout-minutes bounds total wait.
run_child sudo python3 "${script_dir}/apt_wait_locks.py" "$lock_root"

run_child sudo rm -f -- "${lock_root}/etc/apt/sources.list.d/google-chrome.sources"
sources_dir="${lock_root}/etc/apt/sources.list.d"
sources="${sources_dir}/ubuntu.sources"
# Affected GitHub-hosted images update only the Microsoft feed when their Ubuntu source is empty.
# https://github.com/actions/runner-images/issues/15501
if [[ "${RUNNER_ENVIRONMENT:-}" == "github-hosted" && ( ! -f "$sources" || ! -s "$sources" ) ]]; then
  os_release=""
  if [ -f "${lock_root}/etc/os-release" ] && [ -r "${lock_root}/etc/os-release" ]; then
    os_release="${lock_root}/etc/os-release"
  elif [ -f "${lock_root}/usr/lib/os-release" ] && [ -r "${lock_root}/usr/lib/os-release" ]; then
    os_release="${lock_root}/usr/lib/os-release"
  fi
  ID=""
  VERSION_CODENAME=""
  PRETTY_NAME="unknown"
  if [ -n "$os_release" ]; then
    while IFS='=' read -r key value || [ -n "$key" ]; do
      case "$key" in
        ID|VERSION_CODENAME|PRETTY_NAME)
          value="${value%$'\r'}"
          case "$value" in
            \"*\")
              value="${value#\"}"
              value="${value%\"}"
              ;;
            \'*\')
              value="${value#\'}"
              value="${value%\'}"
              ;;
          esac
          case "$key" in
            ID) ID="$value" ;;
            VERSION_CODENAME) VERSION_CODENAME="$value" ;;
            PRETTY_NAME) PRETTY_NAME="$value" ;;
          esac
          ;;
      esac
    done < "$os_release"
  fi
  architecture="$(dpkg --print-architecture)"
  if [[ "$ID" != "ubuntu" || "$architecture" != "amd64" ]] || ! is_ascii_codename "$VERSION_CODENAME"; then
    echo "Cannot restore the Ubuntu archive for this runner: ${PRETTY_NAME:-unknown} ($architecture)." >&2
    exit 1
  fi
  echo "Restoring missing Ubuntu APT sources for $VERSION_CODENAME from Canonical."
  run_child sudo install -d -m 0755 -- "$sources_dir"
  # Record the filename before servicing a signal, so cleanup can remove it.
  temp_status=0
  defer_signal=1
  tmp_sources="$(sudo mktemp -- "${sources_dir}/ubuntu.sources.XXXXXX")" || temp_status=$?
  defer_signal=0
  if (( pending_signal )); then exit "$pending_signal"; fi
  if (( temp_status )); then exit "$temp_status"; fi
  run_child sudo tee -- "$tmp_sources" >/dev/null <<EOF
Types: deb
URIs: https://archive.ubuntu.com/ubuntu/
Suites: $VERSION_CODENAME $VERSION_CODENAME-updates $VERSION_CODENAME-backports
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: https://security.ubuntu.com/ubuntu/
Suites: $VERSION_CODENAME-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
  run_child sudo chmod -- 0644 "$tmp_sources"
  atomic_replace "$tmp_sources" "$sources"
  tmp_sources=""
fi

install_rc=0
run_child sudo apt-get -o Acquire::Retries=3 install -y "$@" || install_rc=$?
if [ "$install_rc" -ne 0 ]; then
  printf 'apt-install: initial install failed (exit %d); refreshing package lists and retrying\n' "$install_rc" >&2
  run_child sudo apt-get -o Acquire::Retries=3 update --error-on=any
  run_child sudo apt-get -o Acquire::Retries=3 install -y "$@"
fi
