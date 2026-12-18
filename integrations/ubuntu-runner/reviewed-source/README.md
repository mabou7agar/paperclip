# Reviewed source delivery

Optional Paperclip Ubuntu operator extension for isolated task clones. Disabled
until installed. A verified source-only grant is the event. Native assignment,
test admission, execution, acceptance and publication remain separate. Ordinary
review text, commits and board comments cannot request delivery.

## Installation

Use Linux with systemd, Python 3.12, Git 2.43+, Incus and Docker. Install
receive.py root-owned at /opt/paperclip-reviewed/receive.py on the target.
Create the dedicated locked pcsource system account with no groups or login
and a 0700 /var/lib/paperclip-reviewed owned by that account on private storage.
No Docker access or shared checkout. Restrict use to trusted reviewed repository
sizes with at least 6 GiB spare and sufficient inode headroom. Treat the checkout
as data. Never execute it with elevated privileges or trust its Git config.

On the Paperclip host install deliver.py and export.sh under the versioned
/opt/paperclip/operators/reviewed-source/current release. Create root-only
/var/lib/paperclip-source with private inbox, events and jobs directories.
policy.json contains company (UUID), projects (project UUID to trusted workspace
basename mapping), runner (Incus name), app and database (container names).
Use only operator inventory, verify root ownership of all parents and keep files
off agent mounts. Install both units, daemon-reload and enable --now
paperclip-reviewed.path. Disable the path before switching releases. Preserve all
claims, receipts and checked out data on rollback.

## Event contract

The trusted approval operator must verify the exact signed or authenticated
review outcome, current supersession and source scope, author and reviewer
independence, lead instruction, policy and available resources. Only after
approval atomically rename a private regular JSON file into inbox on the same
filesystem. Never expose inbox to agents or accept arbitrary webhook bodies.
A new source-only grant is required for each changed revision. Use these keys:

* action (stage-only), company, project, issue (worker UUID), parent (blocked
  lead issue UUID), runner, repository (managed task-repo- suffix included).
* issueVersion, parentVersion (integer status versions), issueUpdated and
  parentUpdated (PostgreSQL UTC timestamps with +00).
* authorRun, review (answered interaction), leadComment UUIDs. verdictHash is
  SHA256 of PostgreSQL result::text encoded as UTF-8. decisionHash covers exact
  UTF-8 lead comment body. These pin operator-verified decisions. No text parsing.
* base, head (full SHA1 commit IDs), diff (SHA256 of canonical git diff from
  base to head), abbrev (reviewed Git abbreviation width).

The root-only path consumer validates live records before export, before import
and before issuing a receipt. It transfers Git objects through Incus stdin only.
No push, patch reconstruction, source hooks, credential copy or fallback fetch.
The isolated receiver rejects unsupported trees including links and submodules.
Inspect jobs/KEY/staged and verify current approvals and files independently
before use. An absent receipt means hold, even if a staged directory exists.
An event with hold or an incomplete claim needs operator reconciliation. Never
delete claims to force replay. Identical source scopes are single use.
Retain evidence and remove retired checkouts only after downstream release.

Run the isolated tools journey with npx e2e run delivery.e2e.ts from here.

Additionally supply canonical, the lowercase SHA256 from
`git diff --no-ext-diff --no-textconv --no-renames --full-index --binary BASE HEAD --`
in the empty bare exporter with no global/system config or checkout attributes.
Set diff to the reviewed digest using --no-renames --abbrev=N instead of
--full-index --binary. Choose N=40 for new approvals. Short legacy hashes must
also match on the receiver or the grant stops. Only base and head snapshots
are included, both shallow, with ancestry verified at export. No intermediate
history. The trusted grant binds these exact hashes to an authenticated
decision, since free-form answers lack structured scope fields.

Use a private 0600 file. One grant is processed per activation, invalid entries
are quarantined under events/invalid-*. Preconfigure Incus local access before
activation. The exporter and transient receiver enforce their own timeouts.
After a hold, inspect both machines, live decisions, event, job and receiver
directory. A missing response is never proof of non-delivery. For a proven
pre-transfer failure an operator may archive the job by atomic rename outside
jobs under a unique incident ID with the path unit stopped and service inactive,
then issue a fresh, distinct approved grant after correcting the cause.
Preserve the event for replay protection. Never do this on ambiguous delivery.

Before activation confirm Incus 6.x local access via /var/lib/incus/unix.socket,
an initialized /root/.config/incus directory, and read-only Docker client access
to inventory. Both clients must work without writes to HOME. Missing or damaged
operator directories require stopping the path and repairing permissions before
resuming. Never substitute an agent identity. Use UTC for the database connection.

Also pin timeline, the SHA256 over both issues' complete comment and interaction
history as computed by verify() in UTC. Verify decisions against that snapshot
and refuse any supersession, including after a hold. Worker, lead and reviewer
must be distinct. For interrupted deliveries compare jobs, events and receiver
directories. An event without a job or a job without staged is a hold. Identify
orphan tmp directories by the service journal, verify no live transfer, then
quarantine them privately until the incident is settled. Never reclaim by age.
