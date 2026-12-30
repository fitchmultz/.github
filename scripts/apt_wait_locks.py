"""Wait for active APT or dpkg processes to release their locks."""

import errno
import fcntl
import os
import sys


def main() -> None:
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
            fd = os.open(
                path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o640
            )
            fds.append(fd)
            try:
                fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                    raise
                sys.stderr.write(f"Waiting for APT/dpkg lock: {path}\n")
                sys.stderr.flush()
                fcntl.lockf(fd, fcntl.LOCK_EX)
    finally:
        for fd in fds:
            os.close(fd)


if __name__ == "__main__":
    main()
