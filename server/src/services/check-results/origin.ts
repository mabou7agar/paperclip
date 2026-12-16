import { and, eq, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, issues, type Db } from "@paperclipai/db";
export type Identity = {sha:string; check:string};

// One explicit check wins over revision-only evidence. Never break ties by recency.
export function selectOrigin(rows: {id:string; label:unknown}[], label:string) {
  const exact = rows.filter(r=>r.label===label);
  const ids = new Set((exact.length ? exact : rows.filter(r=>r.label==null)).map(r=>r.id));
  if (ids.size>1) throw Error("check_origin_ambiguous");
  return [...ids][0] ?? null;
}

export async function resolveOrigin(db:Db, scope:{companyId:string;projectId:string}, r:Identity) {
  const rows = await db.select({id:issues.id,label:sql<string|null>`activity_log.details->>'check'`})
    .from(activityLog).innerJoin(issues,eq(activityLog.entityId,sql`${issues.id}::text`))
    .where(and(eq(activityLog.companyId,scope.companyId),eq(issues.companyId,scope.companyId),
      eq(issues.projectId,scope.projectId),eq(activityLog.actorType,"system"),eq(activityLog.actorId,"operator"),
      eq(activityLog.entityType,"issue"),eq(activityLog.action,"issue.created"),
      sql`${activityLog.details}->>'head' = ${r.sha}`,
      sql`${activityLog.details}->>'source' in ('runner.check','owner.requested_implementation')`));
  const issueId = selectOrigin(rows,r.check);
  if (!issueId) return null;
  // Pin the initiating assignment. A later unrelated turn cannot inherit its result.
  const [first] = await db.select({id:heartbeatRuns.id}).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId,scope.companyId),eq(heartbeatRuns.issueId,issueId)))
    .orderBy(heartbeatRuns.createdAt,heartbeatRuns.id).limit(1);
  if (!first) throw Error("check_origin_pending");
  return first.id;
}

// Explicitly bound callbacks have to respect withdrawn registrations too.
export async function registeredWait(db:Db, companyId:string, issueId:string) {
  const [registration] = await db.select({id:activityLog.id}).from(activityLog).where(and(
    eq(activityLog.companyId,companyId),eq(activityLog.actorType,"system"),eq(activityLog.actorId,"operator"),
    eq(activityLog.entityType,"issue"),eq(activityLog.entityId,issueId),eq(activityLog.action,"issue.created"),
    sql`${activityLog.details}->>'source' = 'runner.check'`)).limit(1);
  return !!registration;
}
