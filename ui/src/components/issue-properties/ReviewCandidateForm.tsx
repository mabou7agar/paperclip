import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "../../api/issues";
import { Button } from "../ui/button";
import {
  buildReviewSubmitUpdate,
  describeReviewRefusal,
  type ReviewRefusal,
} from "../../lib/review-candidate";

interface ReviewCandidateFormProps {
  issue: Pick<Issue, "id">;
  stageType: "review" | "approval";
  /** Sends the PATCH body; rejects with the server's error when it refuses. */
  onSubmit: (data: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}

const fieldClass = "w-full rounded-md border border-border bg-background px-2 py-1 text-xs";

/** Names the commit or document revision a submit puts up for review (R-1). */
export function ReviewCandidateForm({ issue, stageType, onSubmit, onCancel }: ReviewCandidateFormProps) {
  const [kind, setKind] = useState<"git_commit" | "document_revision">("git_commit");
  const [sha, setSha] = useState("");
  const [repository, setRepository] = useState("");
  const [instructions, setInstructions] = useState("");
  const [revisionId, setRevisionId] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<ReviewRefusal | null>(null);
  const [boundRepositories, setBoundRepositories] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const revisionsQuery = useQuery({
    queryKey: ["review-candidate-revisions", issue.id],
    enabled: kind === "document_revision",
    queryFn: async () => {
      const documents = await issuesApi.listDocuments(issue.id);
      const withRevisions = await Promise.all(
        documents.map(async (document) => ({
          key: document.key,
          title: document.title,
          revisions: await issuesApi.listDocumentRevisions(issue.id, document.key),
        })),
      );
      return withRevisions;
    },
  });

  const stageLabel = stageType === "review" ? "review" : "approval";

  const submit = async () => {
    const built = buildReviewSubmitUpdate(
      kind === "git_commit"
        ? { kind, sha, repository, instructions }
        : { kind, documentRevisionId: revisionId },
    );
    if (!built.ok) {
      setLocalError(built.message);
      setRefusal(null);
      return;
    }
    setLocalError(null);
    setRefusal(null);
    setSubmitting(true);
    try {
      await onSubmit(built.update);
      onCancel();
    } catch (error) {
      const next = describeReviewRefusal(error);
      setRefusal(next);
      if (next.boundRepositories.length > 0) setBoundRepositories(next.boundRepositories);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      aria-label={`Submit for ${stageLabel}`}
      data-testid="review-candidate-form"
      className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 p-3"
    >
      <p className="text-xs font-medium text-foreground">What should the {stageLabel} cover?</p>
      <div role="radiogroup" aria-label="Candidate type" className="flex gap-3 text-xs">
        <label className="flex items-center gap-1">
          <input
            type="radio"
            name={`candidate-kind-${issue.id}`}
            checked={kind === "git_commit"}
            onChange={() => setKind("git_commit")}
            data-testid="review-candidate-kind-commit"
          />
          Commit
        </label>
        <label className="flex items-center gap-1">
          <input
            type="radio"
            name={`candidate-kind-${issue.id}`}
            checked={kind === "document_revision"}
            onChange={() => setKind("document_revision")}
            data-testid="review-candidate-kind-document"
          />
          Document revision
        </label>
      </div>

      {kind === "git_commit" ? (
        <>
          <label className="flex flex-col gap-0.5 text-xs">
            Full commit SHA
            <textarea
              rows={2}
              className={`${fieldClass} resize-none break-all font-mono`}
              value={sha}
              onChange={(event) => setSha(event.target.value.replace(/\s+/g, ""))}
              placeholder="40 characters"
              spellCheck={false}
              autoComplete="off"
              data-testid="review-candidate-sha"
            />
          </label>
          <label className="flex flex-col gap-0.5 text-xs">
            Repository (only when the task has several)
            {boundRepositories.length > 0 ? (
              <select
                className={fieldClass}
                value={repository}
                onChange={(event) => setRepository(event.target.value)}
                data-testid="review-candidate-repository"
              >
                <option value="">Choose a repository</option>
                {boundRepositories.map((value) => (
                  <option key={value} value={value}>{value}</option>
                ))}
              </select>
            ) : (
              <input
                className={fieldClass}
                value={repository}
                onChange={(event) => setRepository(event.target.value)}
                placeholder="host/owner/name"
                spellCheck={false}
                autoComplete="off"
                data-testid="review-candidate-repository"
              />
            )}
            {boundRepositories.length > 0 && repository ? (
              <span className="break-all font-mono text-[11px] text-muted-foreground" data-testid="review-candidate-repository-full">
                {repository}
              </span>
            ) : null}
          </label>
          <label className="flex flex-col gap-0.5 text-xs">
            Note for the reviewer (optional)
            <textarea
              className={`${fieldClass} min-h-12`}
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              data-testid="review-candidate-instructions"
            />
          </label>
        </>
      ) : (
        <label className="flex flex-col gap-0.5 text-xs">
          Revision
          {revisionsQuery.isLoading ? (
            <span className="text-muted-foreground">Loading documents…</span>
          ) : revisionsQuery.isError ? (
            <span className="text-destructive" role="alert">Could not load this task's documents.</span>
          ) : (
            <select
              className={fieldClass}
              value={revisionId}
              onChange={(event) => setRevisionId(event.target.value)}
              data-testid="review-candidate-revision"
            >
              <option value="">Choose a revision</option>
              {(revisionsQuery.data ?? []).map((document) => (
                <optgroup key={document.key} label={document.title ? `${document.title} (${document.key})` : document.key}>
                  {document.revisions.map((revision) => (
                    <option key={revision.id} value={revision.id}>
                      Revision {revision.revisionNumber}{revision.changeSummary ? ` — ${revision.changeSummary}` : ""}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          )}
        </label>
      )}

      {localError || refusal ? (
        <p role="alert" className="text-xs text-destructive" data-testid="review-candidate-error">
          {localError ?? refusal?.message}
        </p>
      ) : null}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={submitting}>
          Cancel
        </Button>
        <Button type="button" size="sm" onClick={() => void submit()} disabled={submitting} data-testid="review-candidate-submit">
          {stageType === "review" ? "Run review" : "Run approval"}
        </Button>
      </div>
    </section>
  );
}
