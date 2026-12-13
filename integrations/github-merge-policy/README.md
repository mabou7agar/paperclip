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

## Staging approval dry run

`staging-approval.mjs` adds a separate evaluator for an internal low-risk gate
that is bound to staging evidence. It has `disabled` and `dry_run` modes only,
no GitHub write path and no merge path, and never returns an `admin_*` state.
See [STAGING-APPROVAL.md](STAGING-APPROVAL.md).

Qualification tests use Node's built-in runner:

```sh
node --test integrations/github-merge-policy/*.test.mjs
```
