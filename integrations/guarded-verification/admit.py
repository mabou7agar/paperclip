"""Entry point for the existing board operator, never the agent or a public route."""
import hashlib
import json
import runpy
import subprocess
import sys
from pathlib import Path

from guard import evaluate, require


def preflight(p):
    require(p["runner"] == p["host_id"], "wrong runner")
    def agent(args, data=b""):
        return subprocess.run(["docker", "exec", "-i", "-u", "node", p["container"], *args],
                              input=data, capture_output=True, check=True, timeout=45).stdout

    patch = agent(["git", "-C", p["checkout"], "diff", "--no-ext-diff", "--no-textconv",
                   p["base"], p["candidate"], "--"])
    require(hashlib.sha256(patch).hexdigest() == p["diff"], "checkout mismatch")
    program = Path(__file__).with_name("buildfarm.py").read_text()
    fields = ("mirror", "app", "base", "manifest", "disk_limit", "scenario", "failed_receipt")
    # No agent-controlled SSH identity, interpreter, paths or exit status.
    subprocess.run(["/usr/bin/incus", "exec", p["host_id"], "--cwd", p["root"], "--",
                    "/usr/bin/python3", "-I", "-c", program],
                   input=json.dumps({k: p[k] for k in fields}).encode(),
                   capture_output=True, check=True, timeout=45)
    return True


def main():
    directory = Path(__file__).resolve().parent
    profile = json.loads(Path(sys.argv[1]).read_text())
    helper = Path(profile["helper"])
    require(hashlib.sha256(helper.read_bytes()).hexdigest() == profile["helper_sha256"], "operator drift")
    api = runpy.run_path(str(helper))
    print(evaluate(profile, directory.parent.parent / "admissions.sqlite", api["db"], preflight,
                   api["protected"], apply=sys.argv[2:] == ["--apply"]))


if __name__ == "__main__":
    main()
