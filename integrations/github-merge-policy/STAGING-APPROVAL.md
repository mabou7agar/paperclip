# Staging approval evaluator (dry run)

`evaluateStagingApproval` decides whether a pull request **would** qualify for
an internal low-risk approval, based on evidence from the exact revision tested
on the osarh.xyz staging environment. The design is the OSA-783 synthesis
(OSA-778). This is the dry-run evaluator only (work items W1–W9).

**It writes nothing.** There is no GitHub write path and no merge path in any
mode. The GitHub App stays read-only, and every GitHub call in these modules is
a `GET`. The output is an advisory observation. It never replaces the
independent review, the Claude ACP review, required review stages, or the
CTO and owner gates. It does not create a Paperclip approval or advance a stage.

## Modes

| Mode | Result |
|---|---|
| `disabled` (default when `mode` is omitted) | `disabled` / `policy_disabled` |
| `dry_run` | `would_grant_dry_run`, `not_applicable_no_runtime_change`, `out_of_scope`, or `refused` with reason codes |
| `internal_record` | **Not implemented.** `validateStagingPolicy` throws. Enabling it is CTO decision U-6. |

The new path can never return an `admin_*` state (test 26). The existing
`evaluateMergePolicy` and its `admin_merge_candidate` label are unchanged
(lead decision U-1).

## Modules

| File | Work item | Purpose |
|---|---|---|
| `staging-approval.mjs` | W2, W6 | `evaluateStagingApproval`, `verifyStagingDecisionAtUse`, `validateStagingPolicy` |
| `staging-classify.mjs` | W3 | v1 classifier and literal-PHP check |
| `staging-sources.mjs` | W4 | read-only receipt resolvers, one per trusted source |
| `staging-sanitize.mjs` | W5 | allowlist projection, scanner, scan-receipt binding |
| `staging-ledger.mjs` | W7 (partial) | gate identity, state machine, in-memory compare-and-set |
| `staging-approval.test.mjs` | W8 | fail-closed tests 1–28 and unit tests |

It reuses `isPath`, `isText`, `SHA`, `PROVIDERS` and `githubCheckBlockers`
from `policy.mjs`, which only gained `export` keywords. `evaluateMergePolicy`
keeps every safeguard from `955ac509`: `implementation[]` independence against
every contributor, mandatory `documentPatchSafe`, required and app-pinned
checks, and the CTO merge record.

## Inputs

```js
evaluateStagingApproval(policy, prSnapshot, bundle, trustedSources, ledger?)
```

- **`policy`**: see `validateStagingPolicy`. It has `mode`, `policyVersion`,
  `companyId`, `stagingHost` (`osarh.xyz`), `suites` and `targets`.
  - `suites` maps each test class to `{suiteId, suiteRevision, requiredCases[]}`.
  - Each target has `{repository, baseRef, issueIds[], requiredChecks[], reviewStages[]}`.
  - Each review stage has `{stage, reviewerIds[], independent, provider?}`, and at least one stage must be independent.
- **`prSnapshot`**: the read-only GitHub snapshot from `github.mjs`, plus
  `mergeBaseSha`, `treeSha`, and for each file `status`, `binary` and `headText`.
  `headText` is the head content of `source/lang` files.
- **`bundle`** (`osarh.staging-evidence.v1`): it holds **references only**.
  - `candidate {repository, prNumber, baseRef, headSha, baseSha, mergeBaseSha, treeSha}`
  - receipt references: `implementation`, `ci[]`, `reviews[]`, `tests[]`
  - `staging {branchTipSha, deployRun{runId, headSha}, attestationRef}`
  - `isolation {attestationRef}`
  - sanitized `artifacts[]`, `sanitization`, and `bundleHash`

  Receipt bodies in a bundle are never read.
- **`trustedSources`**:
  - `receipts`: resolvers keyed by source name.
  - `staging`: the H-2 interval and generation contract, `{resolve(ref), currentGeneration()}`.
  - `isolation`: the H-3 pre-flight attestation, `{resolve(ref)}`.
  - `now()`.

  These are inputs. This change adds no revision marker, endpoint, guard or fixture.
- **`ledger`**: an optional store with `read` and `compareAndSet`. Only
  `createMemoryLedger()` exists. Without a ledger nothing is recorded.

## v1 classifier (C-6)

Paths are matched with the leading `source/` removed, so application paths
cannot slip past a high-risk rule.

| Category | Rule | Outcome |
|---|---|---|
| `docs` | `*.md`, `*.rst`, `*.txt` outside `source/{app,bootstrap,config,database,lang,modules,public,resources,routes,storage,vendor,node_modules}/`, with `documentPatchSafe: true` | `not_applicable_no_runtime_change` (never a grant; the existing low-risk merge rule still applies) |
| `i18n_literal` | `source/lang/**/*.json` whose values are all strings, or `source/lang/**/*.php` that is exactly `<?php return [ 'key' => 'literal', … ];`, with nested arrays and comments allowed | requires `unit`, `http_browser` on staging, and `negative` on staging |
| high risk | `auth_permissions`, `db_migration`, `billing_payments`, `tenant_isolation_data`, `deployment_ci`, `credentials_env`, `dependencies` | `high_risk:<category>` |
| active content | `.js`, `.ts`, `.vue`, `.css`, `.blade.php`, `.php` that is not a proven literal, `.html`, `.svg`, `.yml`, … | `high_risk:active_content` |
| anything else | unknown extension, binary, deletion, incomplete file list, missing head text, or a rename with an ineligible side | `unknown_category` |

A rename must be eligible on both sides. The high-risk rules match words such as
`auth`, `password`, `tenant` and `package` anywhere in a path, so standard
Laravel files such as `source/lang/*/auth.php` and `passwords.php` are refused.
That is deliberate.

> **Note for i18n authors (OSA786-D-3).** In v1 the `auth_permissions` rule
> refuses `source/lang/*/auth.php` and `source/lang/*/passwords.php` with
> `high_risk:auth_permissions`, even when the file is a proven literal array.
> This is intended fail-closed behaviour: v1 does not tell a translation of a
> login or password message from a change to authentication. A change to these
> files goes through the normal review and approval path, not this gate.

`integration`, `billing_idempotency` and `cross_tenant` never apply in v1,
because every category that would need them is denied.

## Reason codes

| Code | Meaning |
|---|---|
| `stale_head` | The bundle's head or tree is not the current PR head |
| `base_mismatch` | The bundle's base ref, base SHA or merge-base is not current |
| `candidate_identity_unavailable` | The snapshot lacks a full head, base, merge-base or tree SHA |
| `receipt_tuple_mismatch` | A resolved receipt or artifact is bound to another tuple (for example the B1→B2 replay), or a receipt's scope and tuple name different repositories |
| `receipt_unverifiable` | An unknown source; a source that cannot bind base or does not declare every scope-contract field; a read failure; a missing or malformed binding field; the wrong kind; another environment than the source declares; or another repository, company or task |
| `staging_sha_mismatch` | The staging branch tip or deploy run is not the candidate |
| `staging_interval_unproven` | No H-2 contract; served app, assets or workers not the candidate; generation changed; live generation differs; the attested interval does not contain the decision time; a staging test ran outside the interval; or a test ended before it started |
| `isolation_unproven` | No H-3 attestation, incomplete coverage, or another generation |
| `test_class_missing:<c>` | No receipt for the class from the configured suite, a required case not executed or skipped, zero tests, or a staging class not run against `https://osarh.xyz` |
| `test_failed:<c>` | A failed case |
| `ci_not_clean` | GitHub checks not all successful, a required check missing or app-pinned, unresolved threads, or a missing or failed CI receipt |
| `review_missing:<stage>` | No accepted review from a configured reviewer and provider for the stage, or a review not bound to its stage decision, the reviewer's run and a full candidate SHA |
| `review_stale_sha` | The review, or the candidate SHA its stage decision accepted, is for another head |
| `review_revoked` | The stage decision was revoked, dismissed or invalidated |
| `review_provider_not_independent` | The reviewer is a contributor; an independent stage shares a provider with any contributor; the reviewer's run records no known provider; or there is no implementation receipt |
| `evidence_not_sanitized` | Missing scan receipt, a field outside the allowlist, an identifier outside the policy vocabulary, a finding, an unscanned artifact, a rules-hash change, or a scanner error |
| `bundle_hash_mismatch` | The bundle bytes changed after hashing |
| `high_risk:<c>`, `unknown_category` | Classifier refusals |
| `ledger_integrity_mismatch` | A stored ledger entry for the identity does not match its recomputed dedup key, carries a key it must not carry, or has an unknown status. Nothing is appended |
| `stale_at_use` | From `verifyStagingDecisionAtUse`: anything changed between record and use, or could not be read |
| `not_applicable_no_runtime_change` | Docs only |

## Evidence sanitization (C-8)

- **Order:** field-allowlist projection, then scan, then hash of the final bytes, then a scan receipt bound to those hashes.
- **Accepted types:** only two structured types exist, `test_assertions` and `counts`. There is no free text, and no screenshots, HTML, raw logs or URLs with query strings.
- **Identifiers:** a suite id must be one of the policy's `suites[*].suiteId`, and an assertion name one of its `requiredCases`. A grammar alone would still admit a name written as an identifier, such as `customer.jane.doe`.
- **Aliases:** synthetic aliases are opaque hex (`syn-<8–32 hex>`).
- **Types:** every value must have its primitive type.
- **Rules hash:** `rulesHashFor(vocabulary)` covers the scanner rules, the allowlist and that vocabulary.
- **Claim boundary:** the evaluator claims allowlisted structure with zero scanner findings, not the absence of PII.

## Decision at use (C-4)

The result is a receipt for one observation. Its `inputsHash` covers the tuple,
the classification, policy version, the effective policy content (`policyHash`,
OSA787-FU-INPUT-COVERAGE: mode, version, company, staging host, suites and the
matched target; other targets are excluded), rules hash, bundle hash, the **full**
resolved receipts (implementation, CI, reviews, tests), the staging attestation
and live generation, the isolation attestation, the GitHub checks and the
unresolved-thread state. A source that later reports a different outcome under
the same reference is therefore a new input. The result is always the decision
evaluated now; the ledger never answers with an older stored outcome
(OSA786-FU-3b). A consumer calls
`verifyStagingDecisionAtUse` with a fresh PR snapshot and the same trusted
sources. Any difference, or any read failure, returns `stale_at_use`.

GitHub and Paperclip share no transaction. The guarantee rests on this check at
use, not on an atomic read-and-record.

## Ledger (C-5, W7 partial)

- **Identity:** `gateIdentity = sha256(companyId|repository|prNumber|baseRef|headSha|baseSha|gate)`, full length.
  `policyVersion`, `policyHash` and `inputsHash` are attributes of an attempt, not part of the identity.
  An edited policy body under an unchanged `policyVersion` label changes `policyHash` and
  `inputsHash`, so it is a new attempt and never a duplicate.
- **State machine:** `none → refused* → granted (once) → invalidated`.
  - Entries are only appended: a `pending` marker, then the outcome.
  - **Dedup key (OSA786-FU-3b):** `attemptKey = sha256(canonicalJson({inputsHash, status, reasons}))`,
    over the outcome-affecting inputs **and** the computed outcome. A changed
    outcome is never a duplicate, even if an input were missing from `inputsHash`.
    Each stored outcome carries the key of what was actually written. A
    `pending` marker or an `invalidated` entry carries no key.
  - **Integrity on read (OSA787-FU-LEDGER-INTEGRITY):** every read goes through
    `readLedger`, which recomputes the key of every stored entry. One mismatch,
    a key on a `pending` or `invalidated` entry, or an unknown status throws
    `LedgerIntegrityError`; `recordAttempt` and `invalidate` append nothing, and
    the evaluator refuses with `ledger_integrity_mismatch` (`ledgerWrite: "none"`).
    The key is an unkeyed hash: this detects an entry that disagrees with itself,
    not a writer that recomputes the key over forged content. Write access to a
    persistent store remains its own control.
  - **Result (OSA787-FU-LEDGER-API):** `recordAttempt` says what was written, never what to decide:
    - `{ write: "appended", attempt, entry }`: this call appended `entry`, which may be a downgraded refusal.
    - `{ write: "duplicate", attempt }`: a stored outcome has the same key. Nothing is appended and no entry is returned.
    - `{ write: "lost_grant_race", attempt, winner }`: this call evaluated `granted`, but another writer's grant was stored first.
      Nothing is appended. `winner` is the only stored entry the API ever returns.
  - The evaluator returns the decision it has just computed, with `ledgerWrite:
    "duplicate_input"` and `duplicateOfAttempt`, or `ledgerWrite: "appended"`
    and `ledgerEntry`. `duplicate_input` is not a decision.
  - A grant on an already granted identity is appended as `already_granted`, even with the same inputs, and a grant
    after invalidation as `invalidated`. A stored grant is never a duplicate.
- **Evaluator use:** the evaluator records only `refused` and `would_grant_dry_run`.
  Nothing in this change writes `granted`. Tests 23 and 24 exercise that path on the ledger interface directly.
- **Persistence:** there is **no persistent store**. CTO ruling U-2 accepts the
  issue-document `baseRevisionId` compare-and-set on one designated ledger task,
  but only after test 23 passes against the real document API. That is later
  work, together with U-6.
- **Early refusals:** refusals decided before evidence is read are not recorded.
  These are scope, classification and candidate tuple refusals.

## Trusted sources and base binding (W4, answers U-3)

These samples were read on 2026-12-13 with `GET` calls only, and are
sanitized. A source must attest the base SHA of the revision it observed. A
source that cannot is excluded (`bindsBase: false`), and its receipts refuse
with `receipt_unverifiable`.

| Source | Resolver | Binds head | Binds base | Disposition |
|---|---|---|---|---|
| GitHub check runs (read-only App) | `githubChecksSource` | yes (`head_sha`) | **no** | excluded |
| Paperclip review stages and run records | `paperclipReviewSource` | **no** | **no** | excluded |
| Buildfarm runner job status | `runnerJobSource` | **no** | **no** | excluded |

**GitHub check run** (`GET repos/osarh-admin/osarh-pro/commits/<head>/check-runs`, PR #4091):

```json
{"id":151220190715,"name":"test","head_sha":"26790d9e…","status":"completed","conclusion":"success",
 "app":"github-actions","pull_requests":[{"number":4091,"head":"26790d9e…","base_ref":"production","base":"6a94d74f…"}]}
```

- `pull_requests[].base.sha` is the pull request's stored base, not the base CI
  merged against. At the same read, the `production` tip was `96a7d3c4…`, while
  the check run still reported `6a94d74f…`.
- A `pull_request` Actions run tests an ephemeral merge commit whose SHA is not
  in the check-run record.
- So a check run proves head and conclusion, but not the base.

**Paperclip stage state** (`GET /api/issues/<id>`, `executionState`):

```json
{"status":"completed","currentStageId":null,"lastDecisionId":"fc4202bd-…","lastDecisionOutcome":"approved",
 "completedStageIds":["8ca10e94-…","df00a117-…"],"changesRequestedCount":0}
```

- There is no SHA field anywhere in stage state.
- The run record (`GET /api/issues/<id>/runs`) gives `agentId`, `status` and
  `adapterType` (for example `claude_local`, `codex_local`). It does not give a
  provider field or a SHA.
- A reviewed SHA exists only in comment text written by an agent, which is not a
  trusted receipt.

**Runner job** (`runner-job-status` / `submit-runner-job`):

- A job is bound to `attachmentId` and `packetSha256` (the submitted packet), a
  task and a profile. It is not bound to a repository, head or base.
- A read of a non-existent job returned no structured record. No real job
  sample was available to this run, and none was created.

**Consequence:** with the real sources as they are today, every bundle refuses
with `receipt_unverifiable`. The positive path is exercised only with a test
source that declares `bindsBase: true`.

To use a real source, it must record the full tuple
`{repository, prNumber, headSha, baseSha, mergeBaseSha, treeSha}` at execution
time. Examples:

- a buildfarm record that names the merge commit it tested and its parents
- a Paperclip review record that stores the reviewed head and base

Each of these is a separate change for the source's owner.

## Scope contract per source (OSA786-D-1)

Every source declares the `environment` it reads and `binds`, the fields it
can bind from the real record. A receipt counts only when the source binds
base (`bindsBase`, U-3) **and** declares every field of the scope contract:

`companyId`, `repository`, `prNumber`, `headSha`, `baseSha`, `mergeBaseSha`,
`treeSha`, `environment`, `runId`.

A field a source cannot bind stays `null`. It is never filled in from
configuration or from the bundle. `resolveReceipt` then checks the resolved
receipt:

- a missing or malformed field refuses with `receipt_unverifiable`;
- another company, repository, task, or an environment other than the declared
  one, refuses with `receipt_unverifiable`;
- a scope and tuple that name different repositories refuse with
  `receipt_tuple_mismatch`.

The evaluator then compares the tuple with the candidate, as before.

| Source | `environment` | `binds` | Cannot bind |
|---|---|---|---|
| `githubChecksSource` | `ci` | repository, headSha, environment, runId | companyId, prNumber, baseSha, mergeBaseSha, treeSha |
| `paperclipReviewSource` | `paperclip` | companyId, environment, runId | repository, prNumber and every SHA |
| `runnerJobSource` | `buildfarm` | companyId, environment, runId | repository, prNumber and every SHA |

Setting `bindsBase` to true on any of these alone changes nothing: the source
still lacks fields of the contract and keeps refusing. No source sets it in
this change.

## Paperclip review receipts (OSA786-D-2)

A review counts only when its receipt binds the native stage decision, the
reviewer's run and the candidate's full SHA:

- `decision`: `{ id, stageId, outcome, actorId, runId, candidateSha }`, read from
  the stored `issue_execution_decisions` row;
- `run`: `{ id, agentId, provider }`, the run that created the decision. The
  provider is read from that run only;
- the receipt's `runId` is that run, the decision's run is that run, and the
  decision's actor is the run's agent.

Outcome and reviewer come from the decision, and the provider from the run.
Fields claimed anywhere else in the receipt are ignored. A review that is not
bound in this way, or whose candidate SHA is missing or abbreviated, refuses
with `review_missing:<stage>`. A candidate SHA for another head refuses with
`review_stale_sha`. A revoked, dismissed or invalidated decision refuses with
`review_revoked`. A run with no known provider, or one that shares a provider
with a contributor, refuses with `review_provider_not_independent`.

`paperclipReviewSource` takes `paperclip_review:<issueId>:<decisionId>`. It
reads the decision through an injected `readDecision(issueId, decisionId)`,
because this base has no read route for `issue_execution_decisions`. It reads
the issue and its runs with `GET`. An approval whose stage is no longer in
`completedStageIds` is returned as `invalidated`. The decision row records no
SHA, so `candidateSha` is `null` and every review from this source refuses.
For it to count, two things are needed, each a separate change for the
Paperclip owner:

- a stage decision that records the candidate SHA it accepted;
- a read route for the decision.

## Holds (not addressed here)

- **H-1:** authority to put a chosen candidate SHA on osarh.xyz.
- **H-2:** the served-identity and interval contract. The evaluator only takes it as an input.
- **H-3:** the synthetic-isolation pre-flight attestation.
- **U-4:** a served revision marker or generation endpoint. Owner-gated; not added.
- **U-6:** `internal_record`. Not built.
- **W10:** demonstrations are held until all of the above clear.

## Tests

```sh
node --test integrations/github-merge-policy/*.test.mjs
```
