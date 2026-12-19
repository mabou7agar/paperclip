"""Reduce hourly copies in offline release snapshots. Requires exclusive operator access."""
import argparse
import datetime as dt
import gzip
import json
import os
import re
import stat
from collections import defaultdict
from contextlib import ExitStack
from pathlib import Path

DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
NAME = re.compile(r"paperclip-(\d{8})-(\d{6})\.sql\.gz")


def identity(folder, name):
    info = os.stat(name, dir_fd=folder, follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("expected regular backup")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def validate(folder, name):
    before = identity(folder, name)
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    with os.fdopen(fd, "rb") as raw, gzip.GzipFile(fileobj=raw) as archive:
        if not archive.read(1):
            raise ValueError("empty backup")
        while archive.read(1024 * 1024):
            pass
    if before != identity(folder, name):
        raise ValueError("backup changed")
    return before


def reduce_snapshot(releases, release, apply=False):
    """Only an operator-owned, offline release root is eligible."""
    if not releases.is_absolute():
        raise ValueError("absolute releases path required")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]+", release):
        raise ValueError("invalid release")
    with ExitStack() as stack:
        folder = os.open(releases, DIRECTORY)
        stack.callback(os.close, folder)
        for part in [release, "recovery", "data", "instances", "default", "data", "backups"]:
            folder = os.open(part, DIRECTORY, dir_fd=folder)
            stack.callback(os.close, folder)
        days = defaultdict(list)
        for name in os.listdir(folder):
            match = NAME.fullmatch(name)
            if match:
                dt.datetime.strptime("".join(match.groups()), "%Y%m%d%H%M%S")
                days[match[1]].append(name)
        for names in days.values():
            if len(names) < 2:
                continue
            *older, keep = sorted(names)
            checked = {name: validate(folder, name) for name in names}
            for name in older:
                if any(identity(folder, item) != checked[item] for item in (keep, name)):
                    raise ValueError("backup changed")
                if apply:
                    os.unlink(name, dir_fd=folder)
                print(json.dumps(dict(release=release, keep=keep, redundant=name, removed=apply)), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("releases", type=Path)
    parser.add_argument("offline_release", nargs="+")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    for release in args.offline_release:
        reduce_snapshot(args.releases, release, args.apply)
