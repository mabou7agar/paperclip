"""Derive a disposable worker filter from the running Docker engine's baseline."""
import copy
import hashlib
import json
import sys
from pathlib import Path


SETUP = {"mount", "umount2", "pivot_root", "unshare", "clone"}
FORBIDDEN = {"ptrace", "process_vm_readv", "process_vm_writev", "kcmp", "keyctl",
             "setns", "bpf", "perf_event_open", "open_by_handle_at", "clone3"}


def worker_filter(baseline):
    digest = hashlib.sha256(json.dumps(baseline, sort_keys=True).encode()).hexdigest()
    if digest != "be204d2acdd80cfaba003fbaba8056e86f6ebbbb4d6cdcb1189e14125376bbe3":
        raise ValueError("Requalify changed engine policy")
    policy = copy.deepcopy(baseline)
    if policy["defaultAction"] != "SCMP_ACT_ERRNO" or "SCMP_ARCH_X86_64" not in policy["architectures"]:
        raise ValueError("Unsupported seccomp baseline")
    for rule in policy["syscalls"]:
        if rule["action"] == "SCMP_ACT_ALLOW":
            rule["names"] = [name for name in rule["names"] if name not in FORBIDDEN]
    policy["syscalls"] = [rule for rule in policy["syscalls"] if rule["names"]]
    # Only the helper profile permits user namespace creation and mounts.
    policy["syscalls"].append({"names": sorted(SETUP), "action": "SCMP_ACT_ALLOW"})
    return policy


if __name__ == "__main__":
    spec = json.loads(Path(sys.argv[1]).read_bytes())
    print(json.dumps(worker_filter(spec["linux"]["seccomp"])))
