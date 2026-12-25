import type { Db } from "@paperclipai/db";
import { documentRevisions, executionWorkspaceRepositories, executionWorkspaces, issueDocuments, projectWorkspaces } from "@paperclipai/db";
import { and, eq, ne } from "drizzle-orm";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { canonicalRepositoryId, REVIEW_CANDIDATE_CODES, type CandidateSubmission } from "./review-candidate.js";

type CandidateTask = {
  id: string;
  companyId: string;
  projectId: string | null;
  executionWorkspaceId: string | null;
};

/**
 * Repositories bound to the task: its execution workspace, the extra
 * repositories prepared in that workspace, and the project's workspaces.
 * A repository of another project is never in this set (A1).
 */
export async function boundRepositoryIds(db: Db, task: CandidateTask): Promise<Set<string>> {
  const urls: Array<string | null> = [];
  if (task.executionWorkspaceId) {
    const [workspace] = await db.select({ repoUrl: executionWorkspaces.repoUrl }).from(executionWorkspaces)
      .where(and(eq(executionWorkspaces.companyId, task.companyId), eq(executionWorkspaces.id, task.executionWorkspaceId)));
    urls.push(workspace?.repoUrl ?? null);
    const repositories = await db.select({ repoUrl: executionWorkspaceRepositories.repoUrl, state: executionWorkspaceRepositories.state })
      .from(executionWorkspaceRepositories)
      .where(and(eq(executionWorkspaceRepositories.companyId, task.companyId),
        eq(executionWorkspaceRepositories.executionWorkspaceId, task.executionWorkspaceId)));
    urls.push(...repositories.filter((row) => row.state !== "failed").map((row) => row.repoUrl));
  }
  if (task.projectId) {
    const rows = await db.select({ repoUrl: projectWorkspaces.repoUrl }).from(projectWorkspaces)
      .where(and(eq(projectWorkspaces.companyId, task.companyId), eq(projectWorkspaces.projectId, task.projectId)));
    urls.push(...rows.map((row) => row.repoUrl));
  }
  const ids = new Set<string>();
  for (const url of urls) {
    const id = canonicalRepositoryId(url);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Resolve what a submit names as its candidate. Returns undefined when the
 * request names nothing, so the transition decides (capture or 422).
 * - A document revision must belong to a document of this task in this company.
 * - A declared SHA gets the named repository only if it is bound to the task
 *   (else 422); with no name, the only bound repository (A1).
 * - OP-F1/TL-R1-D3: a SHA that cannot get a repository is refused here, before
 *   anything is persisted, instead of binding a candidate no review can cover:
 *   no bound repository → `candidate_repository_unbound`; several and none
 *   named → `candidate_repository_required` with the bound ids.
 */
export async function resolveReviewCandidateSubmission(db: Db, task: CandidateTask, input: {
  candidateSha?: string | null;
  candidateRepository?: string | null;
  documentRevisionId?: string | null;
}): Promise<CandidateSubmission | undefined> {
  const sha = input.candidateSha ?? null;
  const documentRevisionId = input.documentRevisionId ?? null;
  if (sha && documentRevisionId) {
    throw unprocessable("Name either candidateSha or documentRevisionId, not both.", { code: REVIEW_CANDIDATE_CODES.ambiguous });
  }
  if (documentRevisionId) {
    if (input.candidateRepository) {
      throw unprocessable("candidateRepository applies only to candidateSha.", { code: REVIEW_CANDIDATE_CODES.ambiguous });
    }
    const [owned] = await db.select({ id: documentRevisions.id }).from(documentRevisions)
      .innerJoin(issueDocuments, and(eq(issueDocuments.documentId, documentRevisions.documentId),
        eq(issueDocuments.companyId, documentRevisions.companyId)))
      .where(and(eq(documentRevisions.id, documentRevisionId), eq(documentRevisions.companyId, task.companyId),
        eq(issueDocuments.issueId, task.id),
        // The continuation summary is rewritten by the server on every run; it is never what a reviewer approves.
        ne(issueDocuments.key, ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY)))
      .limit(1);
    if (!owned) {
      throw unprocessable("documentRevisionId must be a revision of a document on this task.", { code: REVIEW_CANDIDATE_CODES.documentInvalid });
    }
    return { kind: "document_revision", documentRevisionId, verification: "server_verified_document" };
  }
  if (!sha) {
    if (input.candidateRepository) {
      throw unprocessable("candidateRepository needs reviewRequest.candidateSha.", { code: REVIEW_CANDIDATE_CODES.ambiguous });
    }
    return undefined;
  }
  const bound = await boundRepositoryIds(db, task);
  if (input.candidateRepository) {
    const named = canonicalRepositoryId(input.candidateRepository);
    if (!named || !bound.has(named)) {
      throw unprocessable("candidateRepository is not a repository of this task's workspace or project.", {
        code: REVIEW_CANDIDATE_CODES.repositoryUnbound,
      });
    }
    return { kind: "git_commit", sha, repositoryId: named, verification: "declared" };
  }
  if (bound.size === 0) {
    throw unprocessable("This task has no repository bound to its workspace or project, so a commit cannot be reviewed here. Bind the repository to the task's project or workspace, or submit a documentRevisionId.", {
      code: REVIEW_CANDIDATE_CODES.repositoryUnbound,
      boundRepositories: [],
    });
  }
  if (bound.size > 1) {
    throw unprocessable("This task has several repositories. Name the one the commit is in with candidateRepository.", {
      code: REVIEW_CANDIDATE_CODES.repositoryRequired,
      boundRepositories: [...bound].sort(),
    });
  }
  return { kind: "git_commit", sha, repositoryId: [...bound][0]!, verification: "declared" };
}
