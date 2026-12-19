import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  heartbeatRuns,
  documentRevisions,
  documents,
  issueDocuments,
  issues,
  type Db,
} from "@paperclipai/db";
import { redactQuarantinedBodyForHigherTrust } from "./source-trust.js";

/** Read the task's durable plan before constructing any provider's assignment. */
export async function getTaskPlanContext(input: {
  db: Db;
  companyId: string;
  issueId: string;
  approvedRevisionId?: string | null;
  exposeLowTrustRaw?: boolean;
}) {
  const { db, companyId, issueId } = input;
  const plan = await db
    .select({
      documentId: documents.id,
      revisionId: documentRevisions.id,
      revisionNumber: documentRevisions.revisionNumber,
      body: documentRevisions.body,
      sourceTrust: documents.sourceTrust,
    })
    .from(issueDocuments)
    .innerJoin(issues, eq(issues.id, issueDocuments.issueId))
    .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.documentId, documents.id),
        input.approvedRevisionId
          ? eq(documentRevisions.id, input.approvedRevisionId)
          : eq(documentRevisions.id, documents.latestRevisionId),
      ),
    )
    .where(
      and(
        eq(issues.id, issueId),
        eq(issues.companyId, companyId),
        eq(issueDocuments.companyId, companyId),
        eq(documents.companyId, companyId),
        eq(documentRevisions.companyId, companyId),
        eq(issueDocuments.key, "plan"),
        isNull(issues.conversationAgentId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  return plan && !input.exposeLowTrustRaw
    ? redactQuarantinedBodyForHigherTrust(plan)
    : plan;
}

// Scope the read to the successful session owner. Never load prior prompt text
// into the current run or trust revision claims from the incoming wake payload.
export async function sessionReceivedPlan(db: Db, input: {
  companyId: string;
  issueId: string;
  agentId: string;
  lastRunId: string;
  sessionId: string;
  revisionId: string;
}) {
  const [receipt] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, input.lastRunId),
    eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.agentId, input.agentId),
    eq(heartbeatRuns.status, "succeeded"),
    eq(heartbeatRuns.sessionIdAfter, input.sessionId),
    or(isNull(heartbeatRuns.sessionIdBefore), eq(heartbeatRuns.sessionIdBefore, input.sessionId)),
    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${input.issueId}`,
    sql`${heartbeatRuns.contextSnapshot}->>'paperclipDeliveredPlanRevision' = ${input.revisionId}`,
  ));
  return Boolean(receipt);
}
