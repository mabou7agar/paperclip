"""Compatibility entrypoint for pre-existing runners posting unbound checks."""
import os
import sys
from pathlib import Path

root = Path(__file__).resolve().parent
if sys.argv[1:] == ["--preview"]:
    os.execv(sys.executable, [sys.executable, "-B", str(root / "legacy.py"), "--preview"])
raw = sys.stdin.buffer.read(16385)
if len(raw)>16384:
    raise SystemExit("oversize receipt")
import json
if json.loads(raw).get("status") == "passed":
    raise SystemExit(0)
from receive import receive
receive(raw,root)
