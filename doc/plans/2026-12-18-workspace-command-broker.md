# Broker-mode workspace commands (OSA-960 items 1–7)

Status: source only, default off. No provider is eligible, so the feature ships disabled.
Design: OSA-963 synthesis revision 0f4f1ab1, OSA-961 proposal §6, OSA-962 challenge X01–X08,
CTO decisions on interaction 3894cea1 (O4, F1 conditional, D1(a′), migration accepted, shared
prequalified image). Platform Lead decisions U-D2, U-D3 and U-D4 are implemented as written.

## What is on and what is off

| Server state | Run record | `workspace_run` |
|---|---|---|
| `PAPERCLIP_WORKSPACE_COMMAND_BROKER_POLICY` unset | none written | legacy U1, unchanged (U-D3) |
| Set, policy sealed and valid, provider in `A1_PROVEN_PROVIDERS`, launch policy active | `commandConfinement: broker` | `{vectorId}` from the sealed catalog, brokered |
| Set, any other case (unsealed, invalid, ineligible provider, no launch policy) | `commandConfinement: disabled` | withheld and denied; never U1 |

`A1_PROVEN_PROVIDERS` is empty. With the env var set every run binds `disabled`.

The record lives in `heartbeat_runs.result_json.commandConfinement`, written once by
`bindRunCommandConfinement`. It is never replaced, so a removed or changed policy cannot move a
broker or disabled run back to U1. A run with broker operations but no record binds `disabled`.
Dispatch reads the run record, not the file. The in-memory binding can only make it stricter.

## Source map

`server/src/services/native-runtime/workspace-command-broker/`:

- `policy.ts`: sealed policy reader, manifest and catalog validation, U-D4 bounds, the confinement decision (items 1, 3).
- `protocol.ts`: Ed25519 envelopes bound to direction, issuer, audience, company, run, grant, digest and sequence. Keys are pinned by generation, and revoked or unknown generations are rejected (item 4, U-D2).
- `channel.ts`: the D1(a′) spool. Messages are published by atomic rename, and correlated by verified content, never by file name.
- `operations.ts`: the durable record (item 5), monotonic transitions, the F1 fence `authorizeStart`, the generation bump and quarantine release.
- `control.ts`: the control-plane coordinator. It handles the start request, the start token, lease renewal and settlement.
- `host/`: the broker host component (item 6). It holds the ledger, the container definition and effective-config check, the lifecycle journal, the per-resource absence checks and quarantine.
- `continuity.ts`: the continuity record built from opaque references (item 7).
- `admission.ts`: binding at run admission, plus control-side wiring.

The authority entry is `#brokerWorkspaceRun` in `paperclip-runner-tool-authority.ts`. The `.git`
deny and the hard local-command guard are in `runner-bridge-tools.ts`. The migration is
`packages/db/src/migrations/0470_native_workspace_command_operations.sql`.

## F1 invalidator serialization

The fence transaction (`authorizeStart`) takes these locks in this order:

1. `#lockAuthorizedMutationContext`: the issue row `FOR UPDATE`, then the run, issue and agent rows `FOR UPDATE`.
2. The `companies` row `FOR SHARE`.
3. The responsible person's `company_memberships` row `FOR SHARE`, when the run has one.
4. The operation row `FOR UPDATE`.

The transaction then rechecks authority with every lock held, and writes `start_authorized`.

| Invalidator | Row it must write | Lock held by the fence | Before fence | Racing fence |
|---|---|---|---|---|
| Reassignment | `issues` (assignee, execution run) | `FOR UPDATE` | start refused, cancel, verified teardown | blocks until `start_authorized` commits; lease renewal fails, cancel, stopped |
| Run cancel | `heartbeat_runs.status` | `FOR UPDATE` | same | same |
| Agent pause / termination | `agents.status` | `FOR UPDATE` | same | same |
| Company pause (incl. budget hard stop) | `companies.status` | `FOR SHARE` | same | same |
| Company access revoked (responsible person) | `company_memberships.status` | `FOR SHARE` | same | same |
| Workspace generation bump | `heartbeat_runs.result_json` (`bumpCommandWorkspaceGeneration`) | `FOR UPDATE` | same | same; renewal compares generation |

Each row was exercised in both orders against real Postgres through the real authority. That is
14 ordered-trace tests in `broker.integration.test.ts`. A trace hook holds the fence transaction
open for 300 ms after the `start_authorized` write. Each test asserts that the invalidator commits
only after the fence commits.

The serialization holds by row lock, whichever service writes the row. Some authority inputs are
not on this list: issue privacy policy rows, project policies and budget ledger accruals. The fence
rechecks them inside its transaction, but no row lock serializes them. They are not among the
CTO's five invalidators, and this residual is reported for the CTO to rule on.

## Stop latency (lease-bounded)

The lease is 3000 ms, renewed every 1000 ms. The start token lives 2000 ms. Once authority is revoked the control plane stops
renewing and sends `cancel`, and the broker kills the command on whichever comes first: the cancel
or lease expiry. The worst case without cancel is the renewal interval plus the lease, 4000 ms.

Measured with a real clock against the fake broker (not real Docker):

- Cancel delivered: **941 ms** and **930 ms** (two runs).
- Cancel dropped, so only lease expiry stops it: **2821 ms** and **2872 ms** (two runs).

## Broker host safety rules (Security Reviewer round 1)

- **Start gate.** The start token lives 2000 ms and the lease 3000 ms, and the broker refuses a
  token that outlives its lease. After the last inspect and the `intent_start` journal write, the
  broker checks token, grant and lease expiry, and any pending cancel, with no await between that
  check and the `docker start` call.
- **Supervision is independent of reporting.** Lease and timeout run from the `docker start`
  invocation, not its acknowledgement. Nothing in the supervision loop awaits Docker, a journal
  write or a send. The `started` journal entry and report are issued without awaiting them, and
  every awaited journal, send, Docker or host call is bounded by wall-clock time (`portTimeoutMs`,
  default 10 s). Kill comes first after any stop decision, and is retried every second until an
  exit is observed or `stopGraceMs` (default 10 s) passes. Logs are read only after that.
- **A failed wait is not an exit.** Only a successful wait counts as an observed exit. A rejected
  wait is handled as unknown liveness: stop, then verify absence, else a blocking quarantine.
- **A create that never answers is ambiguous.** It is retained in a blocking quarantine and
  nothing is deleted by name.
- **Unknown liveness blocks the host.** A cgroup that is not proven empty, or a started container
  not proven gone, becomes a *blocking* quarantine. While one exists the broker refuses every new
  grant (`broker_host_liveness_unknown`) until an operator clears it. If that quarantine cannot be
  recorded, or a handler fails unexpectedly, the broker blocks itself in memory.
- **Per-grant reply boxes.** The broker writes each grant's replies to `to-control/<grantId>/`, and
  the control side reads only its own grant's box. No coordinator, in this process or another
  replica, can consume another grant's replies. A settled grant's box is removed; an unknown one is
  kept for reconciliation.
- **Damaged history is never "never created".** Each grant's ledger entry is read in isolation, so
  one bad entry never aborts the restart sweep. An entry is damaged when any of these holds:
  - its grant record or journal is unreadable or does not parse, apart from a missing journal;
  - an existing journal is empty, or its last write was cut short;
  - its lifecycle is inconsistent: an unknown event, an effect without a create intent, or a start
    or stop without a recorded create.

  Restart recovery puts a damaged grant in a blocking quarantine and deletes nothing. Only a grant
  with no journal file at all is finished as never created, because the create intent is synced
  before any create.
- **Admission is rechecked after queueing**, and quarantine evidence is counted at its current size
  on disk (record plus journal, measured when admission checks it), not a fixed estimate.

## Host-consumer matrix (U7)

`dotWorkspaceRoot` is the execution workspace `cwd` (`heartbeat/runtime-execution.ts:702`).
Server-side git runs there without hardening:

- `workspace-runtime.ts:973` `runGit`: `rev-parse`, `symbolic-ref`, `checkout`. The post-run branch inspection reaches it.
- `workspace-runtime.ts` `executeGitCommand`: `checkout -b`, `add -A`, `commit`, `reset --hard`.
- `packages/adapter-utils/src/workspace-git-stream.ts:34`: `git -C <cwd> status`. The prefix is empty by default.

None of these pass `core.hooksPath=/dev/null` or `core.fsmonitor=false`. That means local
`.git/config` (`core.fsmonitor`, `core.hooksPath`, `filter.*`), hooks and a redirected `.git` file
would execute on the host.

In broker and disabled runs:

- `workspace_write` refuses any path with a `.git` segment at any depth, case-insensitively.
- The brokered command never mounts the workspace.

These two together remove the agent-controlled routes into those consumers that go through the
bridge. Legacy runs keep today's behaviour (U-D3). Follow-up proposal key
`osa960-legacy-u1-default-off`. Hardening the git consumers themselves is a separate proposal
(`osa960-host-git-hardening`).

Other consumers had weaker or unverified reachability for Dot local workspaces: runtime services,
provision scripts, restore and migration helpers. They are listed in the OSA-996 handoff.

## Previous-release story (upgrade-safe-run-state)

- **Carried forward.** A run saved by the previous release has no `commandConfinement`. With the
  env var unset nothing is read or written, and legacy pending receipts replay as `unknown` exactly
  as before.
- **Refused permanently by name.** With the env var set, the run binds `broker` or `disabled`. A
  disabled run carries a named reason (`broker_provider_shell_not_proven`,
  `broker_policy_not_sealed`, …), and its saved receipts are kept.
- **Previous-release server after this one.** It ignores the new table and the new `result_json`
  key. A broker-bound run would fall back to U1 under that server, so do not downgrade while any
  broker-bound run is active. Today none can exist, because no provider is eligible.
- **Rollback.** Stop the writers that run with a sealed broker policy, then
  `DROP TABLE native_workspace_command_operations;`. No other object depends on it.

## Outstanding gaps (not in this change)

- **A1 for each provider.** No provider is eligible.
- **O4 offline qualification.** NoNewPrivs=1, zero CapEff/CapBnd, Seccomp=2, the AppArmor label,
  `unshare -U` denied, no network, and cleanup.
- **Real Docker port.** The `DockerPort` used in production, and a target mount-absence mechanism.
  `mountsReferencing` parses `mountinfo`, but the target source of that data is unproven. An
  unknown answer quarantines.
- **R3** (kernel exposure) and **R4** (actual policy attachment).
- **Genuine P1 resume.** It needs a separately authorized live session.
- **Key provisioning and spool directory ownership.** These are operator work. Nothing is
  provisioned here.
