import { createHash } from "node:crypto";
import { z } from "zod";

const label = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/);
const fields = z.object({
  sourceRunId: z.string().uuid(),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  check: label,
  code: z.string().regex(/^(?:http-[45][0-9]{2}|unexpected-response|assertion|timeout|runner-error)$/),
  passed: z.array(label).max(80),
}).strict();
const consistent = (r:{passed:string[];check:string}) => !r.passed.includes(r.check);
export const failedCheck = fields.refine(consistent, "contradictory check result");
export const callback = fields.partial({sourceRunId:true}).refine(consistent, "contradictory check result");
export type FailedCheck = z.infer<typeof failedCheck>;

export function deliveryKey(issueId: string, r: FailedCheck) {
  // A second callback, run or error string is not a new candidate.
  return "check-result:" + createHash("sha256").update(JSON.stringify([issueId, r.sha, r.check])).digest("hex");
}

export function canResume(input: {
  status: string; currentOwner: string | null; worker: string; busy: boolean;
  held: boolean; session: string | null; saved: string | null; latest: boolean;
}) {
  return input.status === "in_progress" && input.currentOwner === input.worker &&
    !input.busy && !input.held && !!input.session && input.session === input.saved && input.latest;
}
