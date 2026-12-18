# Isolated preview jobs

Operator-only components for the Ubuntu preview adapter. Install under a root-owned private directory. Never accept profiles or executable files from the job. No service or network listener is added.

Apply buildfarm.patch to the reviewed runner source with the normal installation gates. Install hook.py and snapshot.py under /opt/paperclip-preview-jobs. Default off. Only opt in reviewed synthetic, non-secret template fixtures with stable tenant seed inputs. Put one approved cache_key(project, full app commit, SHA256 of state/deployed.manifest, MySQL image ID) per line in the operator-owned state/template-policy. Changes to the app, runner or database image require new pins. Do not edit the manifest. One replaceable private cache slot holds only preview_template on the build host. Every job gets fresh credentials and new primary and isolation databases. Laravel still checks the template fingerprint. Never snapshot central data, sessions or signing keys. A corrupt cache or nonempty restore target stops setup. Inspect the failed setup before quarantining a damaged snapshot.

Run handoff.py PROFILE as the board operator after successful teardown and before closing the dependency. Install in a dedicated private release directory under a stable private ledger directory. The trusted JSON profile pins host (Incus), archive, preview, actor, project, app, runner, runner_sha256, cases (locale-width), endpoint, status, error, company UUID, issue UUID, assignee UUID, version, helper and helper_sha256. This adapter only accepts the buildfarm AI error capture v2 and receipt v1. It attaches only verified screenshots and projected response facts to the designated task. No board comments, authorization decisions, provider launches, raw HAR or credential uploads. Missing or ambiguous captures fail closed. Consult attachment hashes and the persistent ledger for uncertain results. Only the normal dependency closure should notify QA.

To arm delivery when a job is admitted, start handoff.py once with wait_seconds (0–3600) in the trusted profile. This observes only the local terminal marker. A ready marker alone never triggers an upload. No dispatch or repeated upload on failure. Restore accepts the MySQL 8 explicit utf8mb4 spelling for columns already collated utf8mb4_unicode_ci. All row data must remain byte-identical.

## Optional reviewed test admission

Install admission.py and publish.py beside hook.py and snapshot.py on the existing
private Build-1 instance, with immutable root-owned parents. Apply admission.patch
and buildfarm.patch through the reviewed buildfarm release, then pin the resulting
manifest. Keep the existing template-policy file (empty for no legacy pins).
No agent may write to the operator directories, select the host, or invoke the
publisher. This adapter consumes protected operator attestations. An agent's
JSON or a PR comment is never an attestation.

Create /var/lib/paperclip-checks and its grants directory as root mode 0700.
Its policy.json (0600) contains enabled and projects keyed by runner project.
Each entry pins company UUID, actors (array of runner identities), security,
lead and cto reviewer UUIDs, image (immutable Docker ID), manifest (SHA256)
and syntheticTemplates (array of reviewed cache_key hashes). Never share a
running application, writable dependencies, test credentials or tenant databases.
Reuse the existing machine, immutable image, bf-deps cache and synthetic seed.
Changing a pin causes a cold template or denies the grant.

On the protected review completion event the trusted operator must check native
decisions, dependency readiness, current holds and previous results before
supplying the attestation to python3 -IB publish.py on standard input. See
test_lifecycle.py for the schema. Bind votes to fingerprint([scope, manifest,
image, issue]). The operator owns this trust boundary. The adapter does not
read live board state. Withhold or revoke the grant on cancellation or drift.
Pin ready to the SHA256 of the Composer event ready.json. Revoke an unclaimed
grant with publish.py revoke and JSON containing its scope and approval.
Revocations remain in the private revoked directory. A consumed grant needs a
new commit, including after failure. No wildcard or network-facing publisher. Only grant a filter after confirming
the full set of tests it matches on the pinned revision. PHPUnit filters can
match multiple methods or class names. Limit validity to at most one hour.

Use normal bf-test with the full SHA, Feature suite, exact class filter and
serial mode. Existing enabled filters still use native admission. A previously
disabled filter needs an unused grant, a private run database, the original
operator Composer ready receipt and no hold. Admission commits once before
setup. After interruption reconcile attempts.sqlite against native runs.
Never delete the ledger or resubmit to repair a missing response.

## Evidence events on the board host

Install the reviewed preview-jobs directory as current under
/opt/paperclip/operators/preview-jobs. Preserve the existing handoff.sqlite.
Create events, events/inbox and events/jobs there as private root directories.
Install both paperclip-evidence units and enable the path unit only after
verification. The protected operator publishes the existing handoff profile
after teardown (zero wait only), via atomic rename
of a private file into inbox named by the SHA256 of its exact bytes.
Only trusted operator profiles may select the pinned helper and Incus host.
The service consumes them once. Inspect jobs for hold or a missing verified
marker after interruption. No task wake, retry, or provider call is made.
Only the synthetic error capture schema above is supported.

Keep the existing handoff process separate from the spool if observing a live
job. On service failure inspect the journal and inbox permissions. Three rapid
failures stop activation. Reconcile unconfirmed uploads by server hash, repair
the spool, reset the failed path and service, and restart the path only.
Never copy claimed jobs back into the inbox.

Revoke expired unclaimed grants before publishing replacement approvals.
Use only a forced-command bf-agent identity from a protected SSH key mapping.
Never authorize a caller with arbitrary shell or direct sudo access.
The native run network is dedicated to one job and subject to bf access
egress rules. It is not an offline network. Both dependency overlays must
be warm. Setup takes a scoped lock and confirms both mounts before claiming
the test. A setup failure leaves the grant unspent. The application image
is run by ID while the cache key uses its original configured tag.

### Post-install health receipts

Use `doctor_receipt.operator_capture` only inside an already authorized,
supervised Build-1 operator job after the existing admission and idle checks.
Run under isolated Python with a trusted environment, a finite service timeout
and process-group cleanup independent of the SSH client. The operator provisions
`/var/lib/paperclip-doctor-receipts` as a private root-owned directory.
Pass the SHA-256 of the immutable approval and the reviewed deployed manifest
digest. Never derive the key from the invocation time or an agent request.

One approval owns one directory, even after interruption. Recover by reading
the existing receipt locally. Never retry on disconnect. Keep the raw log
private. Verify both manifest hashes, the log digest, exit code and final
verdict. Missing receipts, warnings and drift remain on hold for inspection.
The receipt does not authorize an application test, release or new approval.

### Automatic doctor evidence recovery

After operator installation and review, pin identical admission.py, doctor_receipt.py
and doctor_recovery.py in a dedicated root-owned /opt/paperclip/doctor on the
runner and ship the complete receiver including doctor_delivery.py on the board.
Use isolated Python and keep these directories root-owned and free of bytecode caches. The supervised job passes target=profile to operator_capture.
Use a private immutable doctor-health-v1 profile with kind, company, issue,
assignee (UUIDs), version (statusVersion), project, host, candidate (commit),
selector (Feature class filter), approval and manifest (SHA-256), plus the
existing pinned helper and helper_sha256 on the board. Only use approved inputs.

After the supervised job exits, call doctor_delivery.on_termination(events, profile)
on the board using the protected events directory and original approved profile.
Use the same hook on reconciliation after confirmed termination only. The receiver reads durable process.json even if
the terminal link was interrupted. It verifies scope, exit, project filter,
self-test, verdict, live manifest and private log digest before using the normal
attachment ledger. Older unbound captures stay manual. A missing result remains
held. Resolve ambiguous delivery by checking server hashes and the ledger.
Never resubmit the command. Attachment verification leaves the existing native
review, session and continuation guards in charge. It grants no execution rights.

An SSH or Incus disconnect alone cannot confirm termination. Use the runner
supervisor's stopped unit and durable process receipt. If an earlier delivery
was held, connect the subsequent confirmed result signal to
`doctor_delivery.on_result_available(events, profile)` with the original profile.
The supervisor must call this hook once per confirmed result signal, never on
a timer. It allows one redelivery of evidence that verifies now, including an
existing result previously inaccessible during a transport outage. It does
not establish when the result first became available. Candidate and host are
operator assertions bound to the claim. Only the manifest is measured.
Retain the original hold and inspect the returned event key's verified marker
and native attachment digest. A second hold requires operator inspection.
Never delete claims, poll a missing receipt, or repeat the doctor command.
The runner must be trusted. Install only the three named modules in its reader
directory. The format filter follows the reviewed bf and bf-access print
statements. Verify against the next authorized capture before relying on it.
