import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { documents, documentRevisions, issueDocuments, issueRelations, issues, type Db } from "@paperclipai/db";
import { z } from "zod";
import { forbidden } from "../errors.js";
import { executionIssueCondition } from "./issue-visibility.js";

export const sourcePin = z.object({
  sourceIssueId: z.string().uuid(),
  sourceDocumentId: z.string().uuid(),
  sourceRevisionId: z.string().uuid(),
  candidateSha: z.string().regex(/^[a-f0-9]{40}$/),
  diffSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

type Pin = z.infer<typeof sourcePin> & { userId: string };
type Task = typeof issues.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function deny(): never {
  throw forbidden("Expected the original operator source packet bound to this review");
}

// Legacy source packets carry one literal Git diff and its SHA-256. The operator
// must attest the structured pin as well. Never execute or interpret the patch.
function verifyPacket(body: string, description: string, pin: Pin, identifier: string, key: string) {
  // UUIDs in prose, comments or the patch itself cannot confer authorship.
  // The unique source link must precede the entire immutable packet.
  const prefix = description.slice(0, description.indexOf(body));
  const binding = "/issues/" + identifier + "#document-" + key + ") revision " + pin.sourceRevisionId;
  if (!description.trimEnd().endsWith(body.trimEnd()) || !prefix.includes(binding) ||
      prefix.split("#document-").length !== 2 ||
      [...prefix.matchAll(/\brevision\s+([a-f0-9-]{36})\b/gi)].length !== 1) deny();
  if (description.split(body).length !== 2 || !body ||
      description.split("```diff\n").length !== 2) deny();
  const [header, block] = body.split("```diff\n");
  const [patch, tail, extra] = (block ?? "").split("\n```");
  if (!patch.startsWith("diff --git ") || tail === undefined || tail.trim() || extra !== undefined) deny();
  const hashes = [...header.matchAll(/\bDiff SHA256 ([a-f0-9]{64})\b/g)];
  const candidates = [...header.matchAll(/\bCandidate ([a-f0-9]{40})\b/g)];
  if (candidates.length !== 1 || candidates[0][1] !== pin.candidateSha ||
      hashes.length !== 1 || hashes[0][1] !== pin.diffSha256 ||
      createHash("sha256").update(patch).digest("hex") !== pin.diffSha256) deny();
}

export async function verifySourceCustody(tx: Tx, issue: Task, pin: Pin) {
  let identifier = issue.identifier;
  if (pin.sourceIssueId !== issue.id) {
    if (!issue.projectId) deny();
    const [link] = await tx.select({ identifier: issues.identifier }).from(issueRelations)
      .innerJoin(issues, eq(issues.id, issueRelations.relatedIssueId))
      .where(and(eq(issueRelations.companyId, issue.companyId), eq(issueRelations.issueId, issue.id),
        eq(issueRelations.type, "blocks"), eq(issues.id, pin.sourceIssueId),
        eq(issues.companyId, issue.companyId), eq(issues.projectId, issue.projectId), executionIssueCondition()))
      .for("share");
    if (!link) deny();
    identifier = link.identifier;
  }
  const [source] = await tx.select({ key: issueDocuments.key, body: documentRevisions.body, author: documentRevisions.createdByUserId,
    agent: documentRevisions.createdByAgentId, run: documentRevisions.createdByRunId })
    .from(documentRevisions)
    .innerJoin(documents, and(eq(documents.id, documentRevisions.documentId),
      eq(documents.latestRevisionId, documentRevisions.id), eq(documents.companyId, issue.companyId)))
    .innerJoin(issueDocuments, and(eq(issueDocuments.documentId, documents.id),
      eq(issueDocuments.issueId, pin.sourceIssueId), eq(issueDocuments.companyId, issue.companyId)))
    .where(and(eq(documentRevisions.companyId, issue.companyId), eq(documents.id, pin.sourceDocumentId),
      eq(documentRevisions.id, pin.sourceRevisionId))).for("share");
  if (!source || source.author !== pin.userId || source.agent || source.run) deny();
  if (!identifier) deny();
  verifyPacket(source.body, issue.description ?? "", pin, identifier, source.key);
}
