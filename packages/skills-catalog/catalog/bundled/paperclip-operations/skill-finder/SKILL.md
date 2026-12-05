---
name: skill-finder
description: Find the skills a task, agent or team is missing, install the best match from the Paperclip catalog, the company library or an external registry, attach it to the right agents, and improve installed skills when they fall short, with audit and test runs before anything goes live.
key: paperclipai/bundled/paperclip-operations/skill-finder
recommendedForRoles:
  - ceo
  - manager
  - cto
  - engineer
tags:
  - paperclip
  - skills
  - discovery
  - automation
  - workflow
---

# Skill Finder

Keep every agent equipped for the work it is given. This skill finds the skill a job needs, adds it to the company library, attaches it to the agents that need it, and improves skills that are not good enough. It uses only the company skills API, so it works the same for every company.

Full endpoint details and import source formats are in the `paperclip` skill's `references/company-skills.md`. This skill is the decision workflow on top of them.

## When to use

- A task needs a capability no assigned agent has a skill for (for example: video editing, a payment provider, a design tool, a data format).
- An agent keeps failing the same kind of step, or a reviewer keeps sending back the same kind of defect.
- A new agent or team is being hired: choose its skills up front with `desiredSkills`.
- Someone asks "is there a skill for X?" or "add the skills we need for Y".
- A routine check (for example weekly) reviews whether installed skills have updates or gaps.

## When not to use

- The work needs a connection (an app login or API key), not instructions: use the connections flow (`connections_search` / `connection_request`).
- The missing piece is a one-off fact: put it in the task, not in a skill.

## Step 1: name the gap

Write one line for each missing capability: the job, the inputs, the expected output, and which agent needs it. Example: "Video Editor needs to burn animated captions into an MP4 from an SRT file." Read what the agent already has first:

```
GET /api/agents/{agentId}/skills
GET /api/companies/{companyId}/skills
```

If an installed company skill already covers the gap, go to Step 4 (attach) or Step 6 (improve). Do not install a near-duplicate.

## Step 2: search, best source first

1. **Company library**: `GET /api/companies/{companyId}/skills` and search names, descriptions and tags.
2. **Paperclip catalog** (curated, no network fetch): `GET /api/skills/catalog?q=<words>` (also `kind=bundled|optional` and `category=`), then `GET /api/skills/catalog/{catalogId}/files?path=SKILL.md` to read a candidate.
3. **Company repositories**: `POST /api/companies/{companyId}/skills/scan-projects` with `"mode": "preview"` finds `SKILL.md` files already in the company's own projects.
4. **External registries**: skills.sh (`https://skills.sh/<org>/<repo>/<skill>`), or a GitHub repository the requester names. When the `skills` CLI is available, `npx skills find <query>` searches skills.sh. Repository sources can be scanned with `POST /api/companies/{companyId}/skill-sources/discover`.

Score each candidate against the gap: does its "When to use" match the job, does it fit the agent's tools and adapter, is it maintained (recent commit, clear owner), and what does it need (scripts, executables, network)? Prefer markdown-only skills over script-bearing ones when both do the job.

## Step 3: install

- Catalog skill: `POST /api/companies/{companyId}/skills/install-catalog` with `{"catalogSkillId": "<id>"}`.
- External skill: `POST /api/companies/{companyId}/skills/import` with `{"source": "<skills.sh URL | org/repo/skill | GitHub URL>"}`. Keep a skills.sh URL as is; do not convert it to GitHub.
- Run the audit right after installing: `POST /api/companies/{companyId}/skills/{skillId}/audit`. A hard-stop finding means the skill is removed again (`DELETE /api/companies/{companyId}/skills/{skillId}`) and you pick another candidate. Never bypass an audit finding.

Installing from an external source, or installing a skill that runs scripts, is a governed action when the company's skill policy says so: if the API refuses with a policy error, ask the board with a `request_board_approval` naming the skill, its source and why it is needed.

## Step 4: attach

Installing does not give the skill to anyone. Attach it to each agent that needs it:

```
POST /api/agents/{agentId}/skills/sync
{"mode": "add", "desiredSkills": ["<skill key or id>"]}
```

Use `"mode": "add"`. Use `"replace"` only after explicit confirmation. For a new hire, pass `desiredSkills` on `POST /api/companies/{companyId}/agent-hires` instead.

## Step 5: prove it

Before you say the gap is closed, run the skill once on a real or realistic input:

```
POST /api/companies/{companyId}/skills/{skillId}/test-runs
{"agentId": "<agent>", "content": "<a short realistic request for this job>"}
```

Read the run result (`GET .../test-runs/{runId}`). If it fails, try the next candidate or improve the skill (Step 6). Record which skill closed the gap in a comment on the task that triggered the search.

## Step 6: improve a skill that falls short

Improve when a skill is close but wrong for this company (missing a step, wrong tool, wrong language, outdated API), or when reviews keep finding the same mistake.

1. Read the skill: `GET /api/companies/{companyId}/skills/{skillId}/files?path=SKILL.md`.
2. If the skill is catalog- or registry-managed, fork it first so updates from its origin never overwrite your change: `POST /api/companies/{companyId}/skills/{skillId}/fork` (optionally with `reassignAgentIds` to move agents to the fork). Edit the fork.
3. Save a version before you edit so you can go back: `POST /api/companies/{companyId}/skills/{skillId}/versions` with a `label`.
4. Edit the files: `PATCH /api/companies/{companyId}/skills/{skillId}/files` with `{"path": "SKILL.md", "content": "...", "expectedVersionId": "<current version>"}`.
   - Add what was missing as a short, concrete rule with the reason ("Always export SRT next to the MP4: platforms need it for accessibility").
   - Keep it generic: company specifics (brand, language, accounts, ids) belong in company config, the task, or a reference file, not hard-coded into the skill text.
   - Do not delete the original author's guidance unless it is wrong; mark changes in a short "Changes" section at the end.
5. Re-run the same test run as Step 5. Keep the change only if the result is better; otherwise restore the saved version.
6. For skills that have an origin, check for upstream updates from time to time: `GET .../skills/{skillId}/update-status`, and `POST .../install-update` when a newer origin version is available and it does not conflict with your fork.

## Automatic mode

When you run this skill on a schedule or after a failure without a person asking:

- You may search, install from the Paperclip catalog, attach, test and improve company-managed skills on your own.
- You must ask first (a `request_confirmation` with the skill, source, and reason) before importing from an external registry, installing a script-bearing skill, replacing an agent's whole skill set, or deleting a skill.
- Limit yourself to three installs and three improvements per run, and finish with one summary comment: gaps found, skills installed, attached, improved, and anything waiting for approval.

## Don't

- Don't install a skill nobody needs right now "just in case".
- Don't attach every skill to every agent: keep each agent's set focused on its role.
- Don't edit a catalog- or registry-managed skill in place; fork it.
- Don't copy secrets, tokens or customer data into a skill.
