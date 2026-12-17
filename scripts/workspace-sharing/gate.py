"""Read-only cutover gate. Run with all workspace writers stopped."""
import argparse
import concurrent.futures
from pathlib import Path
import stat
import subprocess


def covered(root, staged, receipt):
    def names(path):
        result = set()
        for entry in path.iterdir():
            if not stat.S_ISDIR(entry.lstat().st_mode):
                raise ValueError('unexpected workspace entry')
            result.add(entry.name)
        return result

    verified = set()
    for row in receipt.read_text().splitlines():
        name, status = row.split()
        if status != 'ok' or name in verified:
            raise ValueError('missing or duplicate verification')
        verified.add(name)
    if not verified or verified != names(root) or verified != names(staged):
        raise ValueError('inventory changed')
    return sorted(verified)


def aliases(path, private=False):
    rows = subprocess.check_output([
        'find', str(path), '-xdev', '!', '-type', 'd', '-links', '+1',
        '-printf', r'%D:%i %n %P\0'
    ])
    groups = {}
    for row in rows.split(b'\0'):
        if row:
            inode, count, name = row.split(b' ', 2)
            groups.setdefault((inode, int(count)), set()).add(name)
    if private and any(len(paths) != count for (_, count), paths in groups.items()):
        raise ValueError('external destination link')
    return {frozenset(paths) for paths in groups.values() if len(paths) > 1}


def verify(source, destination):
    if aliases(source) != aliases(destination, private=True):
        raise ValueError('hardlink topology mismatch: ' + source.name)
    diff = subprocess.check_output([
        'rsync', '-aHAXcni', '--checksum-choice=sha1', '--modify-window=-1',
        '--delete', '--numeric-ids', '--out-format=%i', '--',
        str(source) + '/', str(destination) + '/'
    ])
    if diff:
        raise ValueError('offline comparison failed: ' + source.name)


def check(root, staged, receipt):
    if not stat.S_ISREG(receipt.lstat().st_mode):
        raise ValueError('invalid receipt')
    names = covered(root, staged, receipt)

    def compare(name):
        verify(root / name, staged / name)
        print(name, 'verified', flush=True)

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(compare, names))
    if names != covered(root, staged, receipt):
        raise ValueError('inventory changed during gate')
    print(len(names), 'workspaces verified offline')


if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    for field in ('root', 'staged', 'receipt'):
        cli.add_argument(field, type=Path)
    check(**vars(cli.parse_args()))
