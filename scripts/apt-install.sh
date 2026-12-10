#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "Usage: $0 <package>..." >&2
  exit 1
fi

systemd_root="${PI_APT_SYSTEMD_ROOT:-/run/systemd/system}"
lock_root="${PI_APT_LOCK_ROOT:-}"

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
sudo apt-get -o Acquire::Retries=3 update
sudo apt-get -o Acquire::Retries=3 install -y "$@"
