import { nativeSha256 } from "../canonical.js";

/**
 * Continuity evidence (X08) built only from Paperclip's own opaque records.
 * No auth file is read and no raw provider session ID is accepted: the
 * session is represented by a scoped correlation of Paperclip's task-session
 * reference, so two records can be compared without revealing either.
 */
export type ContinuityInput = {
  companyId: string;
  issueId: string;
  agentId: string;
  provider: string;
  model: string;
  connectionId: string | null;
  /** Opaque Paperclip credential-version reference (for example a grant revision ID). */
  credentialVersionRef: string | null;
  /** Paperclip task-session record ID, never a provider session ID. */
  taskSessionRef: string;
  restrictions: string[];
  /** Provider acknowledged resuming the same saved session. */
  resumeAcknowledged: boolean;
};
export type ContinuityRecord = Omit<ContinuityInput, "taskSessionRef" | "restrictions"> & {
  schema: "paperclip.command-confinement-continuity.v1";
  sessionCorrelation: string;
  restrictionsDigest: string;
};

/** Permanent, named refusal for an incompatible saved identity; saved state is kept. */
export const CONTINUITY_REFUSAL_CODE = "native_command_confinement_identity_incompatible";

const OPAQUE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export function continuityRecord(input: ContinuityInput): ContinuityRecord {
  for (const value of [input.companyId, input.issueId, input.agentId, input.provider, input.model, input.taskSessionRef]) {
    if (!OPAQUE.test(value)) throw new Error("broker_continuity_reference_invalid");
  }
  for (const value of [input.connectionId, input.credentialVersionRef]) if (value !== null && !OPAQUE.test(value)) throw new Error("broker_continuity_reference_invalid");
  return {
    schema: "paperclip.command-confinement-continuity.v1",
    companyId: input.companyId, issueId: input.issueId, agentId: input.agentId, provider: input.provider, model: input.model,
    connectionId: input.connectionId, credentialVersionRef: input.credentialVersionRef, resumeAcknowledged: input.resumeAcknowledged,
    sessionCorrelation: nativeSha256({ scope: "command-confinement-session", companyId: input.companyId, agentId: input.agentId, taskSessionRef: input.taskSessionRef }),
    restrictionsDigest: nativeSha256([...new Set(input.restrictions)].sort()),
  };
}

const COMPARED = ["companyId", "issueId", "agentId", "provider", "model", "connectionId", "credentialVersionRef", "sessionCorrelation", "restrictionsDigest"] as const;

/** Same binding means every compared field is equal and the provider acknowledged the resume. */
export function compareContinuity(before: ContinuityRecord, after: ContinuityRecord) {
  const differences = COMPARED.filter(key => before[key] !== after[key]);
  if (!after.resumeAcknowledged) differences.push("resumeAcknowledged" as never);
  return differences.length ? { same: false as const, code: CONTINUITY_REFUSAL_CODE, differences } : { same: true as const };
}
