# Failed check delivery

This internal command accepts a trusted runner result after the producing task run succeeds and releases its checkout. Build from the repository root with `node server/scripts/check-results/build.mjs /private/path/consume.mjs`. Install beside receive.py and a host-owned scope.json containing companyId, projectId and container. Never grant workers Docker or host SSH access. The operator supplies sourceRunId from the job binding, not from untrusted test output.

Send a failed result on stdin with sourceRunId, status, sha, check, passed and code. The receiver uses the live server modules and database. The server queue performs admission. Never copy a provider session ID into a payload. The host only handles metadata, never test output or credentials. A duplicate is a retained wake receipt, not proof the worker completed.

A task must remain in progress with its original worker and compatible saved session. Preserve the source receipt if delivery fails. Closed tasks, stale results, other project scopes, execution holds, dependency waits and incompatible providers must not be reopened. Unbound results are outside this handler. No background polling or automatic test replay.
