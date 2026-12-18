"""Read-only schema contract. Point PG* at a disposable snapshot with valid rows."""
import json
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch
import deliver


def query(grant):
    with patch.object(subprocess, "check_output", return_value=b"1\n") as call:
        deliver.verify(grant, "unused")
        return call.call_args.kwargs["input"]


if __name__ == "__main__":
    g = json.loads(Path(sys.argv[1]).read_text())
    for changes in [{}, {"issueVersion": g["issueVersion"] + 1},
                    {"parentUpdated": "1970-01-01 00:00:00+00"},
                    {"timeline": "0"*64}, {"verdictHash": "0"*64},
                    {"decisionHash": "0"*64}, {"authorRun": g["review"]}]:
        answer = subprocess.check_output(["psql", "-XqAt", "-v", "ON_ERROR_STOP=1"],
                                         input=query({**g, **changes}))
        if answer != (b"" if changes else b"1\n"):
            raise RuntimeError("unexpected decision for " + str(list(changes)))
