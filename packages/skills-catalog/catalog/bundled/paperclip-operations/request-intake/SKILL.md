---
name: request-intake
description: Take in a bug report or feature request from any source (chat, email, Jira, a customer, an agent), turn it into one well-formed task, deduplicate it, set priority, route it to the right owner, and track it until the requester is told the outcome.
key: paperclipai/bundled/paperclip-operations/request-intake
recommendedForRoles:
  - manager
  - ceo
  - support
  - product
  - engineer
tags:
  - paperclip
  - intake
  - bugs
  - feature-requests
  - triage
  - workflow
---

# Request Intake

Every bug report and feature request ends in exactly one tracked task with an owner, a priority, enough detail to act on, and a promise to tell the requester what happened. This skill covers the whole path: intake, deduplication, classification, routing, follow-through and close-out. It works for any company: nothing here depends on one product, language or customer base.

Use `issue-triage` for tasks that already exist and stalled. Use this skill when a new report or request arrives.

## When to use

- Someone reports something broken, slow, wrong or confusing ("the export button does nothing").
- Someone asks for something new or different ("can you add dark mode").
- A customer chat filed a request through the support tools (`customer_request` with kind `issue` or `feature`), and the resulting task needs to be completed properly.
- Monitoring, a failed run, a review or another agent surfaces a defect that nobody owns yet.
- A batch of raw feedback (a spreadsheet, an email thread, a feedback board export) needs to be turned into tasks.

## When not to use

- A plain question that can be answered now: answer it. File nothing.
- The report is about agent tooling friction itself: use `suggestion-box` (or `complain`).
- The work is already a tracked task you are assigned to: work it.

## Step 1: capture

Record what the requester said in their own words before you rewrite anything. Keep:

- **Who** asked (person, customer account, agent, or system) and **where** (chat channel, email, Jira key, issue id). This is who you report back to.
- **What** they said, quoted.
- **Attachments**: screenshots, recordings, logs, links. Upload them to the task so they survive (see the `paperclip` skill's artifact workflow); never leave them only in a chat.

Answer in the requester's language. Write the task in the company's working language, and keep the original quote.

## Step 2: classify

Decide exactly one kind:

| Kind | Test | Default label |
|---|---|---|
| **Bug** | Something that used to work, or is documented to work, does not. | `bug` |
| **Feature** | A new capability, or a change to intended behaviour. | `feature` |
| **Improvement** | Works as designed, but the design causes friction (copy, speed, layout). | `improvement` |
| **Question / not a defect** | Works as intended and the requester misunderstood. | none; answer and close |

When it is genuinely unclear whether it is a bug or a feature, file it as a bug: a reproduction settles it fastest.

## Step 3: deduplicate

Search before you file:

```
GET /api/companies/{companyId}/issues?q=<two or three distinctive words>
```

Search with the distinctive symptom or feature name, then a synonym. If an open task covers the same root cause:

- Add a comment with the new report (quote, requester, source, attachments). Raise the priority if the new report shows a wider impact.
- Add the new requester to the report-back list in that task's description ("Requested by").
- Do not create a second task.

If the match is `done` but the problem is back, file a new bug that links the old task as related and says "regression of <identifier>".

## Step 4: write the task

Create one task (`POST /api/companies/{companyId}/issues`). Title: a verb and the specific thing, in the requester's terms ("Fix export button on Safari", "Add dark mode to the dashboard"). Put a Jira key in the title only when the task is that Jira issue's work: Paperclip then links and syncs it.

Description template for a **bug**:

```markdown
## Report
> <requester's own words>
Requested by: <who> via <channel/link>

## Steps to reproduce
1. ...
## Expected
...
## Actual
...
## Environment
<app/version/browser/device/account, whatever applies>
## Impact
<who is affected, how many, workaround yes/no>
## Evidence
<uploaded attachments, log lines, run ids>
```

Description template for a **feature or improvement**:

```markdown
## Request
> <requester's own words>
Requested by: <who> via <channel/link>

## Problem to solve
<the job the requester is trying to get done, not their proposed solution>
## Proposed outcome
<what "done" looks like for the requester>
## Acceptance criteria
- [ ] ...
## Out of scope
...
## Open questions
...
```

If a required section is unknown, ask the requester once, in one message, with at most three questions. File the task anyway and mark the gaps as open questions; never hold a report hostage to missing detail.

Labels: list them with `GET /api/companies/{companyId}/labels` and attach with `labelIds`. Create the label (`POST /api/companies/{companyId}/labels`) only if the company has none for that kind.

## Step 5: prioritise

Use the issue priorities `critical`, `high`, `medium`, `low`:

- **critical**: data loss, security exposure, payments broken, or the product is down for many users. No workaround.
- **high**: a core flow is broken for some users, or a workaround exists but is painful. A feature a paying customer is blocked on.
- **medium**: a real defect or valuable feature with a reasonable workaround. The default.
- **low**: cosmetic, rare, or nice to have.

For `critical`, also tell the company owner or on-call immediately (a `request_confirmation` or the company's alert channel), not only the task.

## Step 6: route

Assign exactly one owner (single-assignee model):

1. If the company has a role route or a team agent for this area (support, backend, frontend, design, marketing), assign that agent.
2. Otherwise assign the manager of the area (CTO for engineering, CMO for marketing, product lead for features) and let them delegate.
3. Features that change the product's direction, pricing or a customer commitment go to the CEO or the board as a decision first: create the task with status `in_review` and a `request_board_approval` or `request_confirmation`.

Never assign a human-only decision to an agent, and never leave a new task unassigned.

## Step 7: acknowledge

Reply to the requester in one or two sentences in their language: what you understood, that it is tracked, and what happens next. Do not promise a date unless the owner gave one. Do not expose internal task ids to external customers unless the company's guidance allows it.

## Step 8: follow through and close out

- Bugs: the owner reproduces first. If it cannot be reproduced after a fair attempt, the owner asks the requester for one more detail; if there is still no reproduction, close as `cancelled` with the reason and tell the requester.
- Features: the owner confirms the acceptance criteria with the requester or the manager before building.
- When the task reaches `done`, report back to every requester on the "Requested by" list, through the channel they used, with one plain sentence on what changed and how to see it. Customer chat requests are reported back automatically when the filed task closes; check that it happened.
- When a task is `cancelled` or declined, the requester still hears why.

## Batch intake

For a list of raw feedback, process each item through steps 2 to 6, grouping duplicates first. Finish with one summary comment on the parent task: counts by kind and priority, the created and merged task identifiers, and any item you could not classify.

## Don't

- Don't create one task per message in a conversation about the same problem.
- Don't rewrite the requester's words without keeping the quote.
- Don't silently drop a report you think is invalid: answer it and close it with a reason.
- Don't mark a bug done without evidence that it is fixed (a test, a screenshot, a run, or the requester's confirmation).
