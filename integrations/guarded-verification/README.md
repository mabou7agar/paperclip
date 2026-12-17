# Guarded verification for the board monitor

Use this extension on the trusted operator host only. It accepts a native confirmation, never executes an install or launches a preview directly. The normal runner must enforce admission again at execution. Leave disabled unless the runner already enforces fake isolation, immutable pins, scans, cleanup and one attempt. An acceptance is conditional permission to perform exactly that check. No release or production access is granted.

The independent monitor, never an agent, provisions a root-only profile per candidate from verified deployment records. Never copy a card into a policy. Compare the entire payload against the allowed isolated operation including the exact action, scope, no retries and exclusions. Pin the matching Postgres SHA256 of payload::text, the operator document revision, review, ticket status version and the actual failed receipt. Require an isolated test target and reject ambiguous scope, untrusted changes, any production effects, real data, passed checks or unrelated holds. Keep all guard inputs out of the workspace. The extension does not interpret arbitrary prose, validate new runner designs or authorize a missing receipt.

Install as ROOT/release/src with ROOT and release owned by the operator and mode 0700. Preserve ROOT/admissions.sqlite across every release. Use a single host and ledger. Run python3 -B src/admit.py PROFILE for dry run. Add --apply only in the trusted monitor. Intent commits before the API request. Never clear an uncertain reservation or replay a card. Reconcile against the native receipt. The operator uses local Incus to run a read-only preflight inside the trusted build instance. Require a trusted append-only evidence tree with original receipt mtimes. Latest is determined by nanosecond mtime, ties deny. Any matching pass or incomplete enumeration denies. The read-only preflight is a point-in-time check, not a lock for future work.

Required profile fields

- enabled true, scope isolated-fake-only, company, project, issue, version, lead, actors (ordered security, lead, CTO UUIDs), review, document, revision, payload_sha256.
- candidate and base (full commits), diff (SHA256 from git diff), app (full commit), scenario (locale-width-fake-status), failed_receipt (SHA256), manifest (SHA256 of tab-separated path and blob columns with newlines), disk_limit at most 84.
- runner and host_id (same trusted inventory ID), container, checkout, root, mirror, helper and helper_sha256. The pinned helper provides the existing read-only db and authenticated protected operator functions. Operator settings and program files must be inaccessible to agents.

Run python3 -B -m unittest from src. This adapter covers buildfarm fake HTTP errors only. Add independent trusted adapters for other check types. Rejected cases remain pending.
