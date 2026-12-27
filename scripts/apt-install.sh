#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "Usage: $0 <package>..." >&2
  exit 1
fi

systemd_root="${PI_APT_SYSTEMD_ROOT:-/run/systemd/system}"
lock_root="${PI_APT_LOCK_ROOT:-}"

all_packages_installed() {
  local pkg output line seen=0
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
        path = f"{root}{rel}" if root else rel
        if not os.path.isdir(os.path.dirname(path)):
            continue
        fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o640)
        fds.append(fd)
        fcntl.lockf(fd, fcntl.LOCK_EX)
finally:
    for fd in fds:
        os.close(fd)
PY

sudo rm -f "${lock_root}/etc/apt/sources.list.d/google-chrome.sources"
sources="${lock_root}/etc/apt/sources.list.d/ubuntu.sources"
# Affected GitHub-hosted images update only the Microsoft feed when their Ubuntu source is empty.
# https://github.com/actions/runner-images/issues/15501
if [[ "${RUNNER_ENVIRONMENT:-}" == "github-hosted" && ! -s "$sources" ]]; then
  # shellcheck source=/dev/null
  source "${lock_root}/etc/os-release"
  architecture="$(dpkg --print-architecture)"
  if [[ "$ID" != "ubuntu" || ! "${VERSION_CODENAME:-}" =~ ^[a-z]+$ || "$architecture" != "amd64" ]]; then
    echo "Cannot restore the Ubuntu archive for this runner: $PRETTY_NAME ($architecture)." >&2
    exit 1
  fi
  echo "Restoring missing Ubuntu APT sources for $VERSION_CODENAME from Canonical."
  sudo tee "$sources" >/dev/null <<EOF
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
fi

if ! sudo apt-get -o Acquire::Retries=3 install -y "$@"; then
  sudo apt-get -o Acquire::Retries=3 update --error-on=any
  sudo apt-get -o Acquire::Retries=3 install -y "$@"
fi
