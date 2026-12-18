"""Receive a reviewed Git object closure as an isolated, unprivileged user."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ENV = dict(PATH="/usr/bin:/bin", LC_ALL="C", GIT_CONFIG_NOSYSTEM="1",
           GIT_CONFIG_GLOBAL="/dev/null", GIT_NO_REPLACE_OBJECTS="1",
           GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def git(repo, *args, stdin=None):
    return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args],
                          env=ENV, cwd=repo, stdin=stdin or subprocess.DEVNULL,
                          stdout=subprocess.PIPE, check=True, timeout=180).stdout


def diff_digest(repo, base, head, *options):
    with tempfile.TemporaryFile(dir=repo.parent) as out:
        subprocess.run(["git", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
                        *options, base, head, "--"], env=ENV, cwd=repo, stdin=subprocess.DEVNULL,
                       stdout=out, check=True, timeout=180)
        require(out.tell() > 0, "empty diff")
        out.seek(0)
        return hashlib.file_digest(out, "sha256").hexdigest()


def receive(root, key, base, head, digest, width, stream, canonical):
    for value, size in ((key, 64), (base, 40), (head, 40), (digest, 64)):
        require(re.fullmatch("[0-9a-f]{%d}" % size, value), "invalid identifier")
    require(4 <= width <= 40 and head != base, "invalid scope")
    dest = root / key
    require(not dest.exists(), "already staged")
    require(shutil.disk_usage(root).free > 6 * 1024**3, "disk reserve")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        repo = Path(tmp) / "source"
        repo.mkdir(mode=0o700)
        git(repo, "init", "-q", "--template=", "--object-format=sha1")
        (repo / ".git/shallow").write_text(base + "\n" + head + "\n")
        git(repo, "index-pack", "--stdin", "--max-input-size=1073741824", stdin=stream)
        for rev in (base, head):
            require(git(repo, "cat-file", "-t", rev) == b"commit\n", "not a commit")
        git(repo, "update-ref", "--no-deref", "HEAD", head)
        require(not git(repo, "fsck", "--strict", "--full", "--no-reflogs",
                        "--unreachable", head, base), "extra objects")
        entries = git(repo, "ls-tree", "-rz", "-l", head).split(b"\0")[:-1]
        require(entries and len(entries) <= 100000, "file count")
        size = 0
        for entry in entries:
            mode, kind, _, length = entry.partition(b"\t")[0].split()
            require(mode in (b"100644", b"100755") and kind == b"blob", "unsafe tree")
            size += int(length)
        require(size <= 2 * 1024**3, "tree too large")
        require(diff_digest(repo, base, head, "--full-index", "--binary") == canonical,
                "canonical mismatch")
        require(diff_digest(repo, base, head, f"--abbrev={width}") == digest, "diff mismatch")
        git(repo, "read-tree", "--reset", "-u", head)
        require(git(repo, "rev-parse", "HEAD").decode().strip() == head and
                not git(repo, "status", "--porcelain", "--untracked-files=all"), "dirty")
        # Git attributes may transform a checkout without reporting a dirty file.
        for entry in entries:
            meta, _, name = entry.partition(b"\t")
            mode, _, oid, length = meta.split()
            path = repo / os.fsdecode(name)
            blob = hashlib.sha1(b"blob " + length + b"\0")
            with path.open("rb") as f:
                for chunk in iter(lambda: f.read(1048576), b""):
                    blob.update(chunk)
            require(blob.hexdigest().encode() == oid
                    and bool(path.stat().st_mode & 0o111) == (mode == b"100755"), "checkout drift")
        if sys.platform.startswith("linux"):
            for folder, _, files in os.walk(repo, topdown=False):
                for name in [*files, "."]:
                    fd = os.open(Path(folder) / name, os.O_RDONLY | os.O_NOFOLLOW)
                    try:
                        os.fsync(fd)
                    finally:
                        os.close(fd)
        repo.rename(dest)
        if sys.platform.startswith("linux"):
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        return dict(key=key, head=head, base=base, diff=digest, canonical=canonical, files=len(entries), bytes=size)


if __name__ == "__main__":
    os.umask(0o077)
    require(os.getuid() != 0, "refuse root")
    print(json.dumps(receive(Path("/var/lib/paperclip-reviewed"), *sys.argv[1:5],
                             int(sys.argv[5]), sys.stdin.buffer, sys.argv[6])))
