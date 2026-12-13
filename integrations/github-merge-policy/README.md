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
    "acceptorIds": ["paperclip-delivery-lead-id"]
  }]
}
```

Only documentation changes inside the allowlist can qualify. The command
requires a complete GitHub file list, checks both names in a rename, and holds
documentation patches that are missing, incomplete, or contain active-content
markers. Auth, database, migrations, and changes outside the allowlist require
explicit owner approval. The output includes the risk categories and affected
paths. An approval asserted in an evidence file does not clear this hold.

## Evidence for an exact revision

```json
{
  "repository": "example/project",
  "number": 123,
  "headSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "baseSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "implementation": { "actorId": "paperclip-worker-id", "provider": "openai" },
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
  }
}
```

An eligible result requires passing receipts for each configured check,
independent Claude ACP review, and separate lead acceptance. GitHub must report
an open, ready PR with no unresolved review thread or non-passing check.
`admin_merge_candidate` identifies a qualifying dry run when GitHub reports
`BLOCKED` and `REVIEW_REQUIRED`. GitHub remains authoritative about all of its
branch rules. A clean approved PR reports `normal_merge`. Missing or stale
evidence produces a hold. Both base and head must match current GitHub refs.

Qualification tests use Node's built-in runner:

```sh
node --test integrations/github-merge-policy/policy.test.mjs
```
