import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { agents, agentTaskSessions, agentWakeupRequests, heartbeatRuns, issueComments,
  issueRelations, issues, type Db } from "@paperclipai/db";
import { issueService } from "../issues.js";
import { heartbeatService } from "../heartbeat.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { phaseRoutingService, phaseRouteTaskKey } from "../phase-routing.js";
import { recordEvidence } from "./publication.js";
import { registeredWait, resolveOrigin } from "./origin.js";
import { matchesWait } from "./wait.js";
import { callback, canResume, deliveryKey, failedCheck } from "./contract.js";

// Internal trusted runner only. Scope comes from installation, never from test output.
export async function resumeCheck(db: Db, scope: {companyId: string; projectId: string}, input: unknown) {
  const receipt = callback.parse(input);
  const sourceRunId = receipt.sourceRunId ?? await resolveOrigin(db,scope,receipt);
  if (!sourceRunId) return {state:"unmatched"};
  const result = failedCheck.parse({...receipt,sourceRunId});
  const {companyId, projectId} = scope;
  const [run] = await db.select({id:heartbeatRuns.id, issueId:heartbeatRuns.issueId,
    agentId:heartbeatRuns.agentId, session:heartbeatRuns.sessionIdAfter, user:heartbeatRuns.responsibleUserId})
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.id, result.sourceRunId), eq(heartbeatRuns.status,"succeeded")));
  if (!run?.issueId) throw Error("check_source_invalid");
  const issueId = run.issueId;
  const key = deliveryKey(issueId, result);
  const service = heartbeatService(db);
  return db.transaction(async tx => {
    // Serialize callbacks across processes. Heartbeat owns its own admission transaction.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"check:"+issueId},0))`);
    const [issue] = await tx.select().from(issues).where(and(eq(issues.id,issueId),
      eq(issues.companyId,companyId),eq(issues.projectId,projectId)));
    if (!issue) throw Error("check_scope_invalid");
    const [sent] = await tx.select({id:agentWakeupRequests.id}).from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId,companyId),eq(agentWakeupRequests.idempotencyKey,key))).limit(1);
    if (sent) return {state:"duplicate",issueId,key};
    const registered = await registeredWait(db,companyId,issueId);
    const [worker] = await tx.select().from(agents).where(and(eq(agents.id,run.agentId),eq(agents.companyId,companyId)));
    if (!worker || worker.status!=="idle" || issue.conversationAgentId || !matchesWait(issue,result,Date.now(),registered) || issue.unblockDescriptor || issue.assigneeUserId || issue.hiddenAt ||
        await issueRecoveryActionService(db).getActiveForIssue(companyId,issueId,tx)) throw Error("check_held");
    const [dependency] = await tx.select({id:issues.id}).from(issueRelations)
      .innerJoin(issues,eq(issues.id,issueRelations.issueId)).where(and(eq(issueRelations.companyId,companyId),
        eq(issueRelations.relatedIssueId,issueId),eq(issueRelations.type,"blocks"),
        notInArray(issues.status,["done","cancelled"]))).limit(1);
    const [busy] = await tx.select({id:heartbeatRuns.id}).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId,companyId),eq(heartbeatRuns.issueId,issueId),
      inArray(heartbeatRuns.status,["running","queued","scheduled_retry","pending","deferred"]))).limit(1);
    const [latest] = await tx.select({id:heartbeatRuns.id}).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId,companyId),eq(heartbeatRuns.issueId,issueId)))
      .orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    const route = await phaseRoutingService(db).resolve({companyId,issueId,agentId:worker.id,
      agentRole:worker.role, userId:run.user, adapterType:worker.adapterType,runtimeConfig:worker.runtimeConfig,
      workMode:issue.workMode,isConversation:false});
    if (route && !route.profile) throw Error("check_route_unavailable");
    const taskKey = route ? phaseRouteTaskKey(issueId,route) : issueId;
    const [saved] = await tx.select({id:agentTaskSessions.sessionDisplayId}).from(agentTaskSessions)
      .where(and(eq(agentTaskSessions.companyId,companyId),eq(agentTaskSessions.agentId,run.agentId),
        eq(agentTaskSessions.lastRunId,run.id),eq(agentTaskSessions.taskKey,taskKey!),
        eq(agentTaskSessions.adapterType,route?.profile?.adapterType ?? worker.adapterType)));
    if (!canResume({status:issue.status,currentOwner:issue.assigneeAgentId,worker:run.agentId,
      busy:!!busy || !!issue.executionRunId, held:!!dependency, latest:latest?.id===run.id,
      session:run.session,saved:saved?.id??null})) throw Error("check_context_changed");
    const comment = await db.transaction(async write => {
      const [locked] = await write.select().from(issues).where(and(eq(issues.companyId,companyId),
        eq(issues.id,issueId))).for("update");
      if (!locked || !matchesWait(locked,result,Date.now(),registered)) throw Error("check_wait_changed");
      return recordEvidence(locked,{agent:run.agentId,version:issue.statusVersion,project:projectId},result,async body => {
        const [prior] = await write.select({id:issueComments.id}).from(issueComments).where(and(
          eq(issueComments.companyId,companyId),eq(issueComments.issueId,issueId),
          eq(issueComments.authorType,"system"),eq(issueComments.body,body))).limit(1);
        return prior ?? issueService(db).addComment(issueId,body,{}, {authorType:"system",mirrorToSlack:false},write);
      });
    });
    const wake = await service.wakeup(run.agentId,{source:"assignment",triggerDetail:"system",
      requestedByActorType:"system",requestedByActorId:"staging-check",reason:"issue_commented",
      idempotencyKey:key,allowRunCoalescing:false,
      issueStateGuard:{assigneeAgentId:run.agentId,statuses:["in_progress"],statusVersion:issue.statusVersion},
      payload:{issueId,wakeCommentId:comment.id},contextSnapshot:{issueId,taskId:issueId,
        wakeCommentId:comment.id,source:"staging.check",checkSourceRunId:run.id,
        checkInstruction:"Continue the saved plan. Correct only the failed check. Preserve passed checks and approval gates."}});
    if (!wake) throw Error("check_dispatch_held");
    return {state:"submitted",issueId,key,commentId:comment.id,runId:wake.id};
  });
}
