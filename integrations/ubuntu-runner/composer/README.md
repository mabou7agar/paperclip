# Ubuntu dependency preparation

Call this operator hook on an authorized dependency-readiness event, even before
test admission. Standard builds already call bf-deps on cache misses. This hook
uses the same cache and does not change the buildfarm manifest or start tests.

Install prepare.py root-owned under /opt/paperclip-composer/<revision>. Only the
trusted operator may stage inputs or invoke the hook. From a verified full Git
revision copy only composer.json, composer.lock and packages/ relative to the
application directory. Verify each blob against the pinned repository tree.
Use verify_source on this private directory to calculate INPUTS, publish it
immutably at /var/lib/paperclip-composer/inputs/$INPUTS (root-only parents).
Never use agent paths, PR-supplied commands or credentials. Only trusted reviewed
dependency sources are supported. Require the configured runner image tag to
be immutable and the installed bf-deps version with plugins and scripts disabled.

Point current at the reviewed release. Create inbox and jobs alongside inputs
(mode 0700). Install both units and enable paperclip-composer.path. The protected
operator publishes one JSON file with project, revision and expected (INPUTS)
by atomic rename into inbox, named by SHA256 of its exact bytes. Use canonical
sorted compact JSON. This directory is an authority boundary, never expose it
to agents. There is no polling. Failed events produce hold.json, interrupted
events stay claimed under jobs. Inspect the journal and reconcile before any
new approval. Duplicate events cannot submit a second install.

After the service exits successfully, verify the matching request. A hold.json, disputed.json, orphan or incomplete job always overrides readiness and requires reconciliation. Otherwise attach jobs/<event>/ready.json to the requesting issue as dependency evidence only.
The revision is operator attested. The cache stores packages only, not the
application autoloader. The native workspace overlay handles script execution
and autoloading after separate authorization. Receipt reuse requires matching
metadata, inputs and runtime. A claim left after interruption requires inspection
of native container, network, slot and logs before operator reconciliation. Do
not retry automatically. No scheduler, issue release or permission grant.

Run python3 -B -m unittest test_prepare in this folder for isolated fixtures.

The receipt compares installed metadata, not a full content audit. It relies
on intact native cache contents and private overlays. Never use it as proof
that autoloading or the application passed. On malformed events inspect
quarantine. An interrupted claim or orphan must be reconciled from jobs
and the inbox. An operator must publish by rename on the same filesystem
and fsync the file and inbox before considering submission acknowledged.

If netcreate times out, creation is uncertain. Use the attempt's network name,
paperclip.composer label and attached containers to establish ownership before
cleanup. No automatic removal or re-submission on uncertain ownership.

Duplicate events confer no new readiness. Verify current native marker,
package metadata and image identity before using any historic evidence.
Validation runs entirely inside heavy admission with an internal deadline,
CPU and memory caps. When daemon cleanup is uncertain, consult the validation
claim and check the exact container name and label. Never resubmit a hold.

If the Docker daemon cannot confirm removal, the validation worker retains
the native heavy slot. No automatic polling, timeout release or resubmission.
Read its journal for the exact CID and worker PID. Confirm the container is
absent, verify the same worker process, then send that worker SIGUSR1 for an
absence check. A hold remains even after cleanup. Do not stop the service
or force-kill the supervisor while admission is active. Native slot locks
are process-scoped and cannot survive host death.

The heavy worker also owns the private build network through native builder
exit and removal. Its outer supervisor has no killing deadline. Native queue,
lock and installer deadlines remain. On ambiguous teardown check the claim,
network and builder identity, reconcile them, then signal the named build
worker with SIGUSR1 only after absence. This releases capacity with a hold.

A failed netcreate retains admission too. Wait for definitive daemon settlement
before signaling the worker. A late network still listed keeps the hold.
The operator must never signal from elapsed time or absence of a receipt.

If docker create was interrupted before it returned an ID, no start was
requested and no worker may remain. Once the daemon settles, reconcile
stopped containers by the saved validation name and exact matching
paperclip.validation label. No automatic removal by name.
