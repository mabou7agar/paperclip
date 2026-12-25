import fcntl
import os
import shutil
import stat
from contextlib import contextmanager
from pathlib import Path

GIB = 1024**3
@contextmanager
def budget(store):
    with (store.parent/'budget.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        copies = store/'copies'
        image = store/'copies.raw'
        if (not copies.is_mount() or not stat.S_ISREG(image.lstat().st_mode)
                or image.stat().st_size > 10*GIB or shutil.disk_usage(copies).total > image.stat().st_size
                or shutil.disk_usage(store).free < 16*GIB + image.stat().st_size):
            raise RuntimeError('archive budget unavailable')
        yield


@contextmanager
def pinned(path):
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    fd = os.open('/',flags)
    try:
        if not path.is_absolute() or '..' in path.parts:
            raise ValueError('unsafe root')
        for part in path.parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)
