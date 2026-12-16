import type { FailedCheck } from "./contract.js";

type Owner = { assigneeAgentId: string | null; status: string; statusVersion: number; projectId: string | null };

// Called under a row lock. Immutable historical data is safe even if the queue
// refuses admission after commit. Only the guarded run receives instructions.
export async function recordEvidence(
  locked: Owner | undefined,
  expected: { agent: string; version: number; project: string },
  result: FailedCheck,
  publish: (body: string) => Promise<{id: string}>,
) {
  if (!locked || locked.assigneeAgentId !== expected.agent || locked.status !== "in_progress" ||
    locked.statusVersion !== expected.version || locked.projectId !== expected.project) {
    throw Error("check_ownership_changed");
  }
  return publish(JSON.stringify({type:"staging.check.result",sourceRunId:result.sourceRunId,
    revision:result.sha,check:result.check,status:"failed",code:result.code,passed:result.passed}));
}
