# GitHub merge policy dry run

This operator command reads a GitHub pull request and reports whether it would
qualify for the configured low-risk admin merge policy. The command is read-only.
Use a GitHub CLI identity with repository read access. Modes are `disabled` and
`dry_run`.

```sh
node integrations/github-merge-policy/dry-run.mjs \
  --policy /secure/merge-policy.json --repo example/project --pr 123 \
  --evidence /secure/verified-pr-123.json
```

Keep the policy and evidence outside pull request checkouts. The operator who
controls the policy must verify receipts against the original test results and
Paperclip review and acceptance records before using them. An agent-written
summary, label, or claim is insufficient. CLI output is advisory and carries no
permission to merge.

## Policy

```json
{
  "mode": "dry_run",
  "targets": [{
    "repository": "example/project",
    "baseRef": "production",
    "lowRiskPaths": ["docs/", "README.md"],
    "requiredChecks": ["focused-tests"],
    "reviewerIds": ["paperclip-tech-lead-id"],
    "acceptorIds": ["paperclip-delivery-lead-id"],
    "ctoMergeRecordActorId": "paperclip-cto-id"
  }]
}
```

Only documentation changes inside the allowlist can qualify. The command
requires a complete GitHub file list, checks both names in a rename, and holds
documentation patches that are missing, incomplete, or contain active-content
markers. The current and previous file modes must match regular non-executable
files on the affected sides. Auth, database, migrations, and changes outside the allowlist require
explicit owner approval. The output includes the risk categories and affected
paths. An approval asserted in an evidence file does not clear this hold.

## Evidence for an exact revision

```json
{
  "repository": "example/project",
  "number": 123,
  "headSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "baseSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "implementation": [{ "actorId": "paperclip-worker-id", "provider": "openai" }],
  "checks": [{ "name": "focused-tests", "conclusion": "success", "reference": "buildfarm:run-id" }],
  "review": {
    "actorId": "paperclip-tech-lead-id",
    "provider": "anthropic",
    "transport": "claude_acp",
    "outcome": "accepted",
    "reference": "paperclip:review-receipt-id"
  },
  "acceptance": {
    "actorId": "paperclip-delivery-lead-id",
    "outcome": "accepted",
    "reference": "paperclip:acceptance-receipt-id"
  },
  "ctoMergeRecord": {
    "actorId": "paperclip-cto-id",
    "outcome": "accepted",
    "reference": "paperclip:merge-record-id"
  }
}
```

An eligible result requires passing receipts for each configured check,
independent Claude ACP review, and separate lead acceptance. List every
implementation contributor and their actual provider. Unknown providers and
Claude-authored work stay on the manual path. Set `ctoMergeRecordActorId`
when the repository also requires a CTO merge record.

GitHub must report an open, ready PR with no unresolved review thread or
non-passing check. Required check names from classic protection and rulesets
must appear in the successful rollup. The dry run holds when it cannot read
these requirements or verify a check that is pinned to a specific GitHub App.
`admin_merge_candidate` identifies a qualifying dry run when GitHub reports
`BLOCKED` and `REVIEW_REQUIRED`. This result is a policy preview. A clean
approved PR reports `normal_merge`. Missing or stale evidence produces a
hold. Both base and head must match current GitHub refs.

Qualification tests use Node's built-in runner:

```sh
node --test integrations/github-merge-policy/*.test.mjs
```

## Scheduled dry runs with a GitHub App

Register a private GitHub App under the target repository owner. Grant read
access to Checks, Contents, Metadata, Pull requests, and Commit statuses.
Choose one repository or all repositories in the owning organization. The scanner polls GitHub, so leave
webhooks and event subscriptions off. Keep the app private key in an
owner-restricted credential file outside the repository.

```sh
node integrations/github-merge-policy/scan.mjs \
  --policy /secure/merge-policy.json --repo example/project --base-ref main \
  --app-id APP_ID --installation-id INSTALLATION_ID --repository-id REPOSITORY_ID \
  --private-key /secure/github-app.pem --evidence-dir /secure/verified-receipts
```

Set app visibility to private in GitHub during registration. The scanner
verifies the owning account, a single installation, event subscriptions and
read permissions. In single-repository mode it checks the installation scope
with a metadata-only token before requesting the short-lived scanning token.
The scanner requests token revocation after use. It checks
open PRs for the configured base branch and prints a JSON report. Supply
one or more `--pr` arguments for a focused check. The optional receipt
directory contains operator-verified `<number>.json` files in the format
above. GitHub states alone cannot substitute for those receipts.
Use `--private-key -` to pass the app key through standard input.

The default `--repository-selection selected` requires an installation
containing only the target repository. Use `--repository-selection all` for
a focused single-repository check with an approved all-repository installation.

For organization-wide coverage, choose **All repositories** in the app
installation and run:

```sh
node integrations/github-merge-policy/scan-organization.mjs \
  --policy /secure/merge-policy.json --organization example \
  --app-id APP_ID --installation-id INSTALLATION_ID \
  --private-key - --evidence-dir /secure/verified-receipts
```

Each scan rediscovers the installation's repositories with a metadata-only
credential and scans open PRs on every base branch. Each repository gets a
fresh read-only credential scoped to that repository. Repositories and
branches with no policy require owner approval, even for documents. To
qualify a low-risk change, configure its repository and branch explicitly
and provide the same tests, review, and acceptance receipts as for a
single-repository scan. Organization-mode receipts are under
`<owner>/<repository>/<number>.json` in the evidence directory. Failed
repository or PR reads mark the report partial and the process exits 2.
A configured target missing from the installation is listed in
`unavailableTargets` and marks the report partial. A failed identity or
inventory check stops the scan before it reads PRs.

Schedule invocations without overlap. A thrown per-PR read or receipt error
gets an owner-approval hold and the scan exits 2. Inspect each decision's
reasons for other incomplete input. A partial scan reports a failed service
with its individual PR outcomes preserved. Single-repository mode exits 1
when it cannot list PRs. A GraphQL denial allows the scanner to classify
paths using the REST API, with eligibility held when required checks or
review data cannot be verified. No scan triggers tests, provider runs, GitHub comments, approvals, or merges.

On a Docker-backed Paperclip host, the `systemd/` files provide an hourly
example. Configure `APP_ID`, `INSTALLATION_ID`, `REPOSITORY_ID`, `REPOSITORY`,
`BASE_REF`, `RUNTIME_IMAGE` (a local image ID or a pulled image by digest,
with Node 20 or later and a system CA bundle), and
`RELEASE_DIR` in the service environment file. For organization mode, set
`ORGANIZATION` in place of `REPOSITORY_ID`, `REPOSITORY`, and `BASE_REF`.
Under the release directory, put the
full integration in `integrations/github-merge-policy/`, GitHub CLI 2.48 or
later at `bin/gh`, the company policy in `osarh-policy.json`, and optional
receipts in `evidence/`. Let container UID/GID 65534 read these files while
keeping the parent directory private on the host. Point the service's
`scanner` symlink at the integration folder inside `RELEASE_DIR`. Use root
ownership for the symlink, all release and ancestor directories, and the
executable wrapper. Keep those directories and files writable only by root.
Systemd supplies the credential on standard input. The private state
directory has `status.json` for the most recent attempt and `latest.json`
for the most recent report, which may predate a failed attempt.
