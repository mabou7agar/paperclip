import json
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch

from receive import receive

with tempfile.TemporaryDirectory() as temp:
    root = Path(temp)
    (root/"scope.json").write_text(json.dumps({"companyId":"0"*32,"projectId":"1"*32,
        "container":"local","unmatchedHandler":"legacy.py"}))
    (root/"consume.mjs").touch()
    for state, expected in [("submitted",1),("duplicate",1),("unmatched",2),("unknown",1)]:
        proc = subprocess.CompletedProcess([],0,b'CHECK_RESULT '+json.dumps({"state":state}).encode(),b"")
        with patch("subprocess.run",return_value=proc) as run:
            try:
                receive(b'{"status":"failed"}',root)
                assert state != "unknown"
            except SystemExit:
                assert state == "unknown"
            assert run.call_count == expected
    with patch("subprocess.run",return_value=subprocess.CompletedProcess([],1,b"",b"")) as run:
        try:
            receive(b'{"status":"failed"}',root)
            raise AssertionError("unconfirmed receipt")
        except SystemExit:
            assert run.call_count == 1
