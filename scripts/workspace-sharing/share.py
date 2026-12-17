"""Share identical file extents within one project without replacing any files."""
import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import errno
import fcntl
import json
import os
from pathlib import Path
import stat
import struct
import time

# Linux uapi/linux/fs.h file_dedupe_range with one destination.
REQUEST = struct.Struct('=QQHHIqQQiI')
DEDUPE = 0xc0189436
CHUNK = 16 * 1024 * 1024
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


@dataclass
class Report:
    compared: int = 0
    matched_bytes: int = 0
    different: int = 0
    skipped: int = 0


@contextmanager
def open_peer(root, parts, device):
    """Resolve each component relative to an open directory, never via symlinks."""
    fd = os.dup(root)
    try:
        for part in parts:
            if part in ('', '.', '..') or '/' in part:
                raise ValueError('unsafe component')
            new = os.open(part, READ, dir_fd=fd)
            os.close(fd)
            fd = new
            if os.fstat(fd).st_dev != device:
                raise OSError(errno.EXDEV, 'nested filesystem')
        yield fd
    finally:
        os.close(fd)


def regular(s, device):
    return (stat.S_ISREG(s.st_mode) and s.st_dev == device and s.st_size > 0
            and s.st_nlink == 1 and s.st_uid == os.geteuid())


def share(source, target, device, report):
    src, dst = os.fstat(source), os.fstat(target)
    if (not regular(src,device) or not regular(dst,device)
            or os.path.samestat(src,dst) or src.st_size != dst.st_size):
        report.skipped += 1
        return
    report.compared += 1
    for offset in range(0,src.st_size,CHUNK):
        length = min(CHUNK,src.st_size-offset)
        buf = bytearray(REQUEST.pack(offset,length,1,0,0,target,offset,0,0,0))
        # The filesystem compares bytes while holding both inodes. Never fall
        # back to copying, hardlinking, renaming or overwriting a live file.
        fcntl.ioctl(source,DEDUPE,buf)
        count,status = REQUEST.unpack(buf)[7:9]
        if status == 1:
            report.different += 1
            break
        if status < 0:
            raise OSError(-status,'extent comparison failed')
        if status or count != length:
            raise RuntimeError('incomplete extent comparison')
        report.matched_bytes += count


def scan(directory, since, report):
    with open_peer(directory, (), os.fstat(directory).st_dev) as root:
        device = os.fstat(root).st_dev
        donors = {}
        def fail(exc):
            if exc.errno not in (errno.ENOENT, errno.EACCES, errno.ENOTDIR, errno.ELOOP):
                raise exc
            report.skipped += 1
        names = sorted(n for n in os.listdir(root) if n.startswith('task-'))
        for name in names:
            try:
                for path, dirs, files, parent in os.fwalk(name, dir_fd=root, onerror=fail):
                    if os.fstat(parent).st_dev != device:
                        dirs.clear()
                        continue
                    rel = Path(path).parts[1:]
                    for filename in files:
                        try:
                            s = os.stat(filename,dir_fd=parent,follow_symlinks=False)
                            if not regular(s,device):
                                continue
                            key = (rel,filename,s.st_size)
                            peer = donors.get(key)
                            if peer is None:
                                if len(donors) < 300_000:
                                    donors[key] = (name,s.st_ctime_ns)
                                continue
                            if max(peer[1],s.st_ctime_ns) < since:
                                continue
                            with open_peer(root,(peer[0],*rel,filename),device) as src, \
                                    open_peer(parent,(filename,),device) as dst:
                                share(src,dst,device,report)
                        except OSError as exc:
                            fail(exc)
            except OSError as exc:
                fail(exc)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('directory',type=Path)
    parser.add_argument('state',type=Path)
    args = parser.parse_args()
    if not args.directory.is_mount() or os.geteuid()==0:
        raise SystemExit('requires an isolated project mount and an unprivileged owner')
    with (args.state/'lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        last = args.state/'checkpoint'
        start = time.time_ns()
        since = int(last.read_text()) if last.exists() else 0
        report = Report()
        fd = os.open(args.directory,READ|os.O_DIRECTORY)
        try:
            scan(fd,since if since <= start else 0,report)
        finally:
            os.close(fd)
        temp = args.state/'checkpoint.new'
        temp.write_text(str(start))
        temp.replace(last)
        print(json.dumps(vars(report)))


if __name__ == '__main__':
    main()
