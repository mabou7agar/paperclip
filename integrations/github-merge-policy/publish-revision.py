"""Run unprivileged in the deployment checkout. Never sign during deployment."""
import fcntl
import json
import os
import subprocess
import tempfile
import time
from base64 import b64encode
from pathlib import Path
from cryptography.hazmat.primitives.serialization import load_pem_private_key


def git(*args):
    raw = subprocess.check_output(["git", *args])
    return raw if "-z" in args else raw.rstrip(b"\n")


def publish():
    cfg = json.loads(Path(os.environ["REVISION_CONFIG"]).read_bytes())
    with open(".git/staging-deploy.lock", "r") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        sha = git("rev-parse", "HEAD").decode()
        if git("symbolic-ref", "--short", "HEAD").decode() != cfg["ref"]:
            raise ValueError("wrong branch")
        changed = set(git("diff", "--no-ext-diff", "--name-only", "-z", "HEAD").decode().split("\0")) - {""}
        if changed - set(cfg["generated"]):
            raise ValueError("unexpected tracked changes")
        root = Path(cfg["public"])
        if root.is_symlink() or not root.resolve().is_relative_to(Path.cwd()):
            raise ValueError("invalid public directory")
        entry = root / "index.php"
        if entry.is_symlink() or git("hash-object", str(entry)) != git("rev-parse", "HEAD:" + str(entry)):
            raise ValueError("entrypoint mismatch")
        key = load_pem_private_key(Path(os.environ["REVISION_KEY"]).read_bytes(), None)
        data = {k: cfg[k] for k in ("host", "repository", "ref")}
        data.update(sha=sha, observed=int(time.time()), generatedChanges=len(changed))
        payload = json.dumps(data).encode()
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as out:
            try:
                out.write(json.dumps(dict(payload=b64encode(payload).decode(),
                                          signature=b64encode(key.sign(payload)).decode())).encode())
                out.flush()
                os.fchmod(out.fileno(), 0o644)
                if git("rev-parse", "HEAD").decode() != sha:
                    raise ValueError("checkout changed")
                os.replace(out.name, root / "paperclip-revision.json")
            finally:
                Path(out.name).unlink(missing_ok=True)


if __name__ == "__main__":
    publish()
