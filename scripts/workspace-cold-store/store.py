import os
import stat
import subprocess
import tempfile
from pathlib import Path

UID = 1000
def reader(source):
    if isinstance(source, int):
        return './', dict(cwd=f'/proc/self/fd/{source}', pass_fds=(source,))
    return str(source)+'/', {}


def sync(source, destination, *options):
    src, opts = reader(source)
    subprocess.run(['rsync', '-aHAXc', '--no-times', '--numeric-ids', *options,
                    '--', src, str(destination)+'/'], check=True,
                   user=UID, group=UID, extra_groups=[], **opts)


def check_metadata(entry):
    if (entry.st_uid, entry.st_gid) != (UID, UID):
        raise ValueError('unsupported archive ownership')
    if not (stat.S_ISREG(entry.st_mode) or stat.S_ISDIR(entry.st_mode) or stat.S_ISLNK(entry.st_mode)):
        raise ValueError('unsupported archive entry')
    if entry.st_mode & (stat.S_ISUID | stat.S_ISGID):
        raise ValueError('privileged mode')


def link_groups(root):
    """Compare aliases within this tree only, ignoring links to other snapshots."""
    groups = {}
    def fail(error):
        raise error
    fd = os.dup(root) if isinstance(root, int) else os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        check_metadata(os.fstat(fd))
        for directory, dirs, files, parent in os.fwalk('.', dir_fd=fd, onerror=fail):
            for name in files + dirs:
                entry = os.stat(name, dir_fd=parent, follow_symlinks=False)
                check_metadata(entry)
                if entry.st_nlink > 1 and not stat.S_ISDIR(entry.st_mode):
                    groups.setdefault((entry.st_dev, entry.st_ino), set()).add((directory, name))
        return {frozenset(group) for group in groups.values() if len(group) > 1}
    finally:
        os.close(fd)


def verify(source, other):
    src, opts = reader(source)
    changes = subprocess.check_output(
        ['rsync', '-aHAXcni', '--no-times', '--delete', '--numeric-ids',
         '--', src, str(other)+'/'], user=UID, group=UID, extra_groups=[], **opts)
    if changes or link_groups(source) != link_groups(other):
        raise ValueError('snapshot verification failed')


def restore(snapshot, destination):
    destination.mkdir(mode=0o700)
    os.chown(destination, UID, UID)
    sync(snapshot, destination)
    verify(snapshot, destination)


def archive(source, store, key):
    # Store is a private host directory outside container mounts.
    target = store/key
    if target.exists():
        verify(source, target)
        return target
    seed = next(store.glob('snap-*'), None)
    # A seed with intra-tree aliases can silently couple otherwise independent files.
    if seed and link_groups(seed):
        seed = None
    with tempfile.TemporaryDirectory(dir=store) as scratch:
        draft = Path(scratch)/'snapshot'
        check = Path(scratch)/'restore'
        os.chown(scratch, UID, UID)
        sync(source, draft, *(['--link-dest='+str(seed)] if seed else []))
        restore(draft, check)
        verify(source, check)
        os.rename(draft, target)
    return target
