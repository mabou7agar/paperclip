# Start Paperclip on another project

Use this fork with a ready team on any software project. The team in `starter/software-team` is generic: its first task is to study your repository and write down how it works.

## What you get

| Agent | Job | Runs on |
|---|---|---|
| CTO | Plans, accepts risky changes, owns the project guide | Claude |
| Delivery Lead | Splits work, keeps it moving, ships | Claude |
| Engineer A, Engineer B | Build features and fixes | Claude, Codex |
| Tech Lead (Reviewer) | Reviews every change | Claude |
| Security Reviewer | Reviews payments, sign-in, permissions and data | Codex |
| QA Engineer | Tests as a user and records pictures and video | Claude |
| UX/UI Designer | Guides and judges screens | Claude |

## Choose where to run it

**On an existing Paperclip: add a second company.** Companies are separate: each has its own agents, tasks, skills and connections. They share the server's processor, memory and disk. This is the quickest way.

**On its own server:** follow [Docker](../../doc/DOCKER.md), "Full stack (with PostgreSQL)". Create the secrets once, keep them out of Git, and back up the database and the data folder. Put it behind HTTPS and sign-in before anyone else can reach it.

## Set it up

1. **Import the team.** From a copy of this repository, with its packages installed and the CLI signed in to your Paperclip:

   ```sh
   pnpm paperclipai company import ./starter/software-team --target new --new-company-name "My Project" --dry-run
   ```

   Read the preview, then run it again with `--yes` instead of `--dry-run`. The agents arrive **paused**, so nothing runs or costs anything yet.
2. **Connect the AI accounts.** In the new company open Connections and add Claude and OpenAI. If you only have one of them, open the agents that use the other and change their harness.
3. **Connect the code.** Add GitHub under Connections, then add your repository to the project "Main Project". Give read and write access to that repository only.
4. **Optional: design skills.** Under Skills, import Impeccable and UI/UX Pro Max from their own repositories, read them, and attach them to the engineers and the designer.
5. **Start the first task.** Resume all eight agents, then move "Understand the project and write its shared guide" from Backlog to To do. It is already assigned to the CTO.
6. **Read the CTO's summary** and answer its questions. Merge the pull request with `AGENTS.md` and `DESIGN.md`. Now give the team its first feature.

## What the first task writes

- `AGENTS.md`: the product, its users, the main flows, where things live, a table of existing features, how to run, test and ship.
- `DESIGN.md`, if the project has screens.
- Missing docs for the main flows.
- **Shared memory:** one page that all agents read before each task: what is being built, your decisions, how to ship, and lessons.

## Before you let it ship

Decide these yourself and have the CTO write them in `AGENTS.md`:

- Which branch is live, and does a merge start a deploy?
- Is there a test system that agents may use? Which test account? Name it only; keep the password in Paperclip's secrets.
- Which changes always need your yes? The team asks you by default for production access, new permissions, secrets, paid services, deleting data and turning features on.
- Where do backups live, and how do you go back to the last version?

## Copy an existing company instead

```sh
pnpm paperclipai company export <company-id> --out ./my-company --include company,agents,skills
```

Read the result before you share or import it. Agent instructions can hold names, addresses and rules that belong to the old project.

## Keep it healthy

- Don't run heavy tests on the machine that runs Paperclip. Agents start only when it has free processor time.
- Leave free disk space for the agents' copies of your repository. Plan the size of one full copy, with its installed packages, for each open task.
- Update by building a new image, backing up the database first, and keeping the last image to go back to.

## What was tested

On 25 December 2026 the package was imported into an empty Paperclip (`8b8af294`, no network and no AI accounts). All eight agents, their reporting lines and instructions, seven skills, the project and the first task arrived. The team has not yet run on a real second project.
