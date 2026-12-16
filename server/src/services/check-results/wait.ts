import type { Identity } from "./origin.js";

const service = "runner-check";
const reference = (r:Identity) => service+":"+r.sha+":"+r.check;

// Install on the initial in-progress assignment, before its first wake.
// A terminal issue clears its monitor via the normal execution-policy transition.
export function checkAssignment(r:Identity, now=Date.now()) {
  if (!/^[0-9a-f]{40}$/.test(r.sha) || !/^[a-z][a-z0-9._-]{0,63}$/.test(r.check)) throw Error("check_identity_invalid");
  const deadline = new Date(now+30*60_000).toISOString();
  return {
    assignment:{status:"in_progress",executionPolicy:{mode:"normal",commentRequired:true,stages:[],
      monitor:{serviceName:service,scheduledBy:"board",kind:"external_service",externalRef:reference(r),
        notes:"Awaiting runner result",nextCheckAt:deadline,timeoutAt:deadline,maxAttempts:1,recoveryPolicy:"escalate_to_board"}}},
    evidence:{source:"runner.check",head:r.sha,check:r.check},
  } as const;
}

type Wait = { executionPolicy:Record<string,unknown>|null; executionState:Record<string,unknown>|null;
  monitorNextCheckAt:Date|null; monitorWakeRequestedAt:Date|null };
export function matchesWait(issue:Wait, r:Identity, now=Date.now(), registered=false) {
  const {executionPolicy:p,executionState:s}=issue;
  if (!p && !s) return !registered && !issue.monitorNextCheckAt && !issue.monitorWakeRequestedAt;
  const m=p?.monitor as Record<string,unknown>|undefined;
  const state=s?.monitor as Record<string,unknown>|undefined;
  return !!p && p.mode==="normal" && !p.reviewGuard && !p.requiredQualityReview && !p.reviewPreset && !p.authorizationPolicy && !p.maxReviewRounds && !p.reviewEscalationAgentId &&
    Array.isArray(p.stages) && p.stages.length===0 && s?.status==="idle" && !s.currentStageId &&
    state?.status==="scheduled" && m?.serviceName===service && m.externalRef===reference(r) &&
    m.kind==="external_service" && m.scheduledBy==="board" && !issue.monitorWakeRequestedAt &&
    (issue.monitorNextCheckAt?.getTime()??0)>now;
}
