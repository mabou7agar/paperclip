# Addressed questions and confirmations across dependencies

These notes describe how addressed questions, review confirmations and the
deferred-receipt worker interact with blocked tasks. They were kept from the
former `doc/execution-semantics.md` (removed upstream) because production
depends on this behavior. The code and its tests remain the source of truth.

## Addressed cards on dependency-blocked tasks

Blocked issues stay idle while blockers remain unresolved. As an exception:

A pending question or confirmation explicitly addressed to an authorized agent
other than the task's current owner and the card's creator is
an attention exception at both admission and queued-run claim. The server verifies
the current persisted card, company, issue, kind, audience and recipient; a wake
reason or context flag alone grants nothing. This permits the recipient to answer
while a task dependency is unresolved, without transferring assignment, resolving
the dependency, waiving execution gates or authorizing implementation. Resolved,
stale, misaddressed and human-only cards do not qualify, and final dispatch still
revalidates the interaction. Existing saved runs and session identities retain
their format; this change adds no automatic retry or polling.

## Cancellation before provider dispatch

A run cancelled before provider dispatch for `issue_assignee_changed` or `issue_interaction_changed` releases its issue queue through normal guarded promotion. This includes a review request that is no longer current while waiting. The cancellation transaction retains the company recovery hint and notifies the existing deferred-receipt worker for saved requests on that issue; a cancelled obsolete request never starts a provider or consumes the current request. A crash between cancellation and immediate promotion leaves the original saved receipt available to reconstruction. Pause, Stop, review, quota, budget and execution-reconciliation holds still apply. Session and task context records are unchanged.

## Restart recovery

Addressed pending questions and review confirmations remain obligations for their explicit recipient after a restart, including when that recipient is not the task assignee. Recovery selects the existing receipt only while the same card and audience remain current, revalidates the normal interaction policy, and uses ordinary release admission. It preserves assignment, original request/context and all pause, Stop, access and execution-reconciliation holds. It creates no replacement wake.

## Addressed dispositions from unfinished blockers

A task owner may answer a current card addressed by another agent when its saved
source run belongs to that agent's unfinished blocking task. This includes a
transitive blocker through an unfinished lead task. Creation and queued dispatch
recheck the same company, source run, worker assignment, dependency path, card
audience and pending status. The run uses the existing dependency-blocked
interaction mode; it neither completes blockers nor grants execution, review or
approval authority beyond the card. Self-addressed cards and cards without this
source provenance cannot manufacture an exception. Resolved cards, completed
dependency branches, removed links and reassigned sources lose this exception.
Existing state and compatible provider sessions carry forward without migration.
No new polling, scheduler, automatic test rerun or task reassignment is added.

The canonical pending-card event (`interaction-pending:<card ID>`) is consumed
once under the issue lock, including after its run finishes. A saved deferred
receipt reserves that event until normal promotion; duplicates cannot create
additional deferred receipts. A skipped admission
or a terminal cancellation before start does not consume the event. A genuinely
repaired gate may admit the same retained
card without replacing it. The receipt and pending card remain durable truth;
repeated notification does not create another provider turn.

A parent owner who resolved a blocking worker's addressed confirmation also owes
one decision follow-up. Its accepted or rejected event is checked against the
persisted card, current blocking worker and dependency path, current parent owner,
resolver run and continuation policy. The resolver must settle successfully before
queued dispatch. This turn records the decision and delegates its required next
step; it does not unblock implementation or waive any approval or access gate.
Each resolved canonical event reserves delivery through deferral and is consumed
once. It cannot replay its pending attention turn or authorize completed tests.
