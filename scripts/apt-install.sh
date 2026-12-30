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

if [ -z "$lock_root" ] && command -v dpkg-query >/dev/null 2>&1 && all_packages_installed "$@"; then
  echo "All requested APT packages are already installed: $*"
  exit 0
fi

if [ -d "$systemd_root" ] && command -v systemctl >/dev/null 2>&1; then
  sudo systemctl stop apt-daily.timer apt-daily-upgrade.timer || true
  if command -v systemd-run >/dev/null 2>&1; then
    sudo systemd-run --property="After=apt-daily.service apt-daily-upgrade.service" --wait /bin/true
  fi
fi

# Wait in the kernel (F_SETLKW F_WRLCK, matching Debian/apt apt-pkg/contrib/fileutl.cc GetLock)
# for any active apt or dpkg process to release all locks; step timeout-minutes bounds total wait.
sudo python3 - "$lock_root" <<'PY'
import fcntl
import os
import sys

root = sys.argv[1]
locks = [
    "/var/lib/apt/lists/lock",
    "/var/lib/dpkg/lock-frontend",
    "/var/lib/dpkg/lock",
    "/var/cache/apt/archives/lock",
]
fds = []
try:
    for rel in locks:
        path = os.path.join(root, rel.lstrip("/")) if root else rel
        if not os.path.isdir(os.path.dirname(path)):
            continue
        fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o640)
        fds.append(fd)
        try:
            fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.stderr.write(f"Waiting for APT/dpkg lock: {path}\n")
            sys.stderr.flush()
            fcntl.lockf(fd, fcntl.LOCK_EX)
finally:
    for fd in fds:
        os.close(fd)
PY

sudo rm -f "${lock_root}/etc/apt/sources.list.d/google-chrome.sources"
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
  tmp_sources=""
  cleanup_tmp_sources() {
    if [ -n "$tmp_sources" ]; then
      sudo rm -f -- "$tmp_sources" || true
    fi
  }
  trap cleanup_tmp_sources EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  sudo install -d -m 0755 -- "$sources_dir"
  tmp_sources="$(sudo mktemp "${sources_dir}/ubuntu.sources.XXXXXX")"
  sudo tee -- "$tmp_sources" >/dev/null <<EOF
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
  sudo chmod -- 0644 "$tmp_sources"
  atomic_replace "$tmp_sources" "$sources"
  tmp_sources=""
  trap - EXIT INT TERM HUP
fi

install_rc=0
sudo apt-get -o Acquire::Retries=3 install -y "$@" || install_rc=$?
if [ "$install_rc" -ne 0 ]; then
  printf 'apt-install: initial install failed (exit %d); refreshing package lists and retrying\n' "$install_rc" >&2
  sudo apt-get -o Acquire::Retries=3 update --error-on=any
  sudo apt-get -o Acquire::Retries=3 install -y "$@"
fi
