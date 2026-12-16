"""Trusted host command, invoked through the operator's existing SSH boundary."""
import base64
import json
from pathlib import Path
import subprocess
import sys
import uuid

def receive(raw, root):
    scope = json.loads((root / "scope.json").read_text())
    if len(raw) > 16384:
        raise ValueError("oversize receipt")
    event = json.loads(raw)
    if event.pop("status", None) != "failed":
        raise ValueError("only failed checks accepted")
    payload = base64.b64encode(json.dumps(event).encode()).decode()
    proc = subprocess.run([
        "docker", "exec", "-i", "-u", "node", "-w", "/app",
        "-e", "CHECK_COMPANY_ID=" + str(uuid.UUID(scope["companyId"])),
        "-e", "CHECK_PROJECT_ID=" + str(uuid.UUID(scope["projectId"])),
        "-e", "STAGING_RECEIPT=" + payload, scope["container"],
        "server/node_modules/.bin/tsx", "--input-type=module"
    ], input=(root / "consume.mjs").read_bytes(), capture_output=True, timeout=120)
    for line in proc.stdout.splitlines():
        if line.startswith(b"CHECK_RESULT ") and proc.returncode == 0:
            outcome = json.loads(line.split(b" ", 1)[1])
            if outcome.get("state") == "unmatched":
                if "sourceRunId" in event or "unmatchedHandler" not in scope:
                    raise SystemExit("check_origin_missing")
                # Only a validated negative lookup can reach the original triage path.
                subprocess.run([sys.executable, "-B", str(root / scope["unmatchedHandler"])],
                               input=raw, check=True, timeout=95)
                return
            if outcome.get("state") not in ("duplicate", "submitted"):
                raise SystemExit("unconfirmed result")
            print(line.decode())
            return
    for line in proc.stderr.splitlines():
        if line.startswith(b"check_") and len(line)<80:
            print(line.decode(),file=sys.stderr)
    raise SystemExit("no confirmed check delivery")

if __name__ == "__main__":
    receive(sys.stdin.buffer.read(16385), Path(__file__).resolve().parent)
