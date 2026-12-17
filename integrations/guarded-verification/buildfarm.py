"""Trusted build host preflight. Run over pinned SSH with an operator profile on stdin."""
import fcntl
import hashlib
import json
import math
import os
import stat
import shutil
import subprocess
import sys
from pathlib import Path


def receipts(base):
    # Root-owned runner archive layout: audit.log, .staging and run/logs.
    for name in os.listdir(base):
        entry = base / name
        mode = entry.lstat().st_mode
        if name == "audit.log" and stat.S_ISREG(mode):
            continue
        if not stat.S_ISDIR(mode):
            raise ValueError("unexpected evidence entry")
        if name == ".staging":
            if os.listdir(entry):
                raise ValueError("evidence pending")
            continue
        logs = entry / "logs"
        if not stat.S_ISDIR(logs.lstat().st_mode):
            raise ValueError("invalid logs")
        for file in os.listdir(logs):
            if file.endswith(".receipt.json"):
                path = logs / file
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError("invalid receipt")
                yield info.st_mtime_ns, path.read_bytes()


def inspect(root, p):
    disk = shutil.disk_usage(root)
    used = math.ceil(100 * disk.used / (disk.used + disk.free))
    if not 0 < used < p["disk_limit"] <= 84:
        return False
    if any((root / "previews").iterdir()):
        return False
    if any((root / "state/slots/exclusive").iterdir()) or any((root / "state/slots/queue").iterdir()):
        return False
    manifest = (root / "state/deployed.manifest").read_text().splitlines()
    blobs = []
    for line in manifest:
        name, blob, _, commit, *_ = line.split("\t")
        if commit != p["base"] or ".." in Path(name).parts or Path(name).is_absolute():
            return False
        path = root / name
        if path.is_symlink() or not path.is_file() or root not in path.resolve().parents:
            return False
        data = path.read_bytes()
        if hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest() != blob:
            return False
        blobs.append(name + "\t" + blob + "\n")
    if not blobs or hashlib.sha256("".join(blobs).encode()).hexdigest() != p["manifest"]:
        return False
    failures = {}
    for timestamp, raw in receipts(root / "evidence/previews"):
        receipt = json.loads(raw)
        if receipt.get("schema") != "bf-preview.ai-error-receipt.v1":
            continue
        scenario = "{lang}-{width}-fake-{fake_status}".format(**receipt)
        if scenario == p["scenario"]:
            if receipt["ok"] is not False or receipt["fake_status"] not in (429, 500):
                return False
            if timestamp in failures:
                return False
            failures[timestamp] = hashlib.sha256(raw).hexdigest()
    return bool(failures) and failures[max(failures)] == p["failed_receipt"]


def check(root, p):
    with (root / "state/deploy.lock").open() as deploy, (root / "state/preview/lock").open() as preview:
        for lock in (deploy, preview):
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        app = subprocess.check_output(["git", "--git-dir", str(root / p["mirror"]), "rev-parse",
                                       "--verify", "--end-of-options", p["app"] + "^{commit}"], timeout=10)
        return app.decode().strip() == p["app"] and inspect(root, p)


if __name__ == "__main__":
    sys.exit(0 if check(Path.cwd(), json.load(sys.stdin)) else 1)
