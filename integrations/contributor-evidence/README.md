# Managed workspace contributor evidence

Read-only operator integration for a frozen comparison with an answered lead
decision. Results are historical corroboration. Agent-controlled Git metadata,
timestamps and text cannot prove authorship by themselves. The output never
grants approval, changes routing, invokes a provider or wakes an issue.

1. Trusted operator only. Supply chain.py with an isolated, operator-controlled bare
   mirror (standard GitHub origin, no filters or custom drivers, Git with merge-tree
   and no-lazy-fetch support) and the protected JSON export below. Verify repository,
   PR, production ref, workflow identities, effective reviewer route and exact
   decision independently. Never use agent input as a packet or path.
2. Run python3 -IB chain.py MIRROR EXPORT. The export binds base, head, fork
   (production ancestor immediately preceding work), diff (SHA256, binary,
   full index, no renames), commits in order (sha, parents, verified and account
   from GitHub compare), and scope (repository owner/name, pr number, company,
   issue UUID, version, workspace, worker, reviewer, reviewProvider, decision).
   workflows is keyed by merge SHA. Each record contains run (id, actor login,
   head_sha, status, conclusion, event) and jobs from the trusted production
   push sync workflow. Supply name, id, status, head_sha and start/completion
   times. For legacy non-matrix sync only, supply updateJob and updateLine
   from that exact GitHub job. Check capture origin and signature verification
   independently. Aggregate CI failures remain separate. Only contiguous authored
   commits followed by deterministic production merges are supported.
3. Place validate.py and facts.sql in a versioned root-owned release at
   /opt/paperclip/operators/contributor-evidence/current. Configure DB_CONTAINER,
   DB_USER, DB_NAME and APP_CONTAINER in the unit's private EnvironmentFile.
   Install both units with approved and results directories under
   /var/lib/paperclip-contributors (0700). Enable the path unit. Only operators
   can publish. Atomically rename the verified chain output into approved as
   SHA256-of-bytes.json. The directory event validates pending packets. The
   oneshot can also be invoked after a missed event. No polling or retries.
4. Read results with the identical filename. Missing, disputed, stale or held
   evidence must stay held. Check the live decision, scope, exact head, reviewer
   identity and actual provider again before using a receipt for review routing.
   No transfer across revisions. A new decision, changed evidence or policy
   requires a new separately authorized input. Never delete a receipt to retry.
   The service uses the existing operator Docker boundary, reads no credentials
   from projects, and only queries structured run and handoff metadata plus
   worktree reflog transitions. Run python3 -B -m unittest in this directory.

For legacy workflows verify the workflow at the production revision lacks a
verification matrix. Supply the API run's workflow_id and path plus an independently
trusted legacyWorkflow {id,path,revision} on that record. Conflicting jobs hold.
Decision matching is mentions-only, including for rejections and mixed revisions.
Read the actual decision separately. The application container must have Python 3
and standard .paperclip/worktrees linked metadata. No Git or helpers run there.

Use Python 3.11+ for GitHub UTC timestamps. Authored commits require unique, contiguous first-parent HEAD movements in chronological order. Repeated checkouts or gaps require manual attribution.
