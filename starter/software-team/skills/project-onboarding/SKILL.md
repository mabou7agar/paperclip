---
name: project-onboarding
description: Study a repository and write its AGENTS.md, DESIGN.md, missing docs and the shared memory page, so every agent understands the product and its flows. Use on a new project, or when one of these files is missing or wrong.
---

# Project onboarding

Goal: someone who has never seen the project can design a change without missing an existing feature.

## 1. Study
- Read the README, the docs, the build and test configuration and the deployment files.
- List who uses the product and what each of them does.
- Follow the three to five most important flows through the code, from the first screen or request to the final result. Note every step that writes data, moves money, sends a message or calls another service.
- List the existing features and the folder where each one lives.
- Find out how to run it, test it, preview it and ship it. Run the tests once if that is safe and needs no production access.

## 2. Write
Add to existing files, never replace them. Use a pull request.
- **`AGENTS.md`** at the root: the product and its users, the main flows, where things live, a table "existing feature: start here", how to run, test and ship, and the rules that are easy to break.
- **`DESIGN.md`**, if there are screens: layouts, components, colours, type and states in use, with file paths, languages and screen sizes. Take this from the code, not from taste.
- **Docs** for the main flows, in the folder and format the project already uses.
- **Shared memory:** create a task titled "Shared memory" that stays open, with a document `memory`: what is being built now, owner decisions with their links, how to ship, machines and test accounts by name only, and lessons. Under 1,500 words.

## 3. Check
- Every path you wrote exists.
- Every claim comes from the code or a run. Mark the rest "not verified".
- No secret, password, token or customer data.
- Pick one recent feature and ask: would these files have shown its designer everything it touches? Add what is missing.

## 4. Report
Post on the task: the files, what you verified, what you couldn't, and at most five questions for the owner, the most important first.
