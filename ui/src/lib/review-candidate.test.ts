import { describe, expect, it } from "vitest";
import { ApiError } from "../api/api-error";
import { buildReviewSubmitUpdate, describeReviewRefusal, isReviewCandidateRefusal, reviewedCandidateEcho } from "./review-candidate";

const SHA = "b".repeat(40);

describe("buildReviewSubmitUpdate", () => {
  it("builds a commit submit with the SHA lower-cased and the repository named", () => {
    const result = buildReviewSubmitUpdate({
      kind: "git_commit", sha: ` ${SHA.toUpperCase()} `, repository: " github.com/o/r ", instructions: "",
    });
    expect(result).toEqual({
      ok: true,
      update: {
        status: "in_review",
        reviewRequest: { instructions: `Review commit ${SHA}`, candidateSha: SHA },
        candidateRepository: "github.com/o/r",
      },
    });
  });

  it("leaves candidateRepository out when none is named", () => {
    const result = buildReviewSubmitUpdate({ kind: "git_commit", sha: SHA, repository: "", instructions: "Check it" });
    expect(result.ok && result.update).toEqual({
      status: "in_review", reviewRequest: { instructions: "Check it", candidateSha: SHA },
    });
  });

  it("refuses a short SHA before sending anything", () => {
    expect(buildReviewSubmitUpdate({ kind: "git_commit", sha: "abc123", repository: "", instructions: "" }))
      .toMatchObject({ ok: false, field: "sha" });
  });

  it("builds a document submit and refuses an empty choice", () => {
    expect(buildReviewSubmitUpdate({ kind: "document_revision", documentRevisionId: "rev-1" }))
      .toEqual({ ok: true, update: { status: "in_review", documentRevisionId: "rev-1" } });
    expect(buildReviewSubmitUpdate({ kind: "document_revision", documentRevisionId: "" }))
      .toMatchObject({ ok: false, field: "documentRevisionId" });
  });
});

describe("reviewedCandidateEcho", () => {
  it("echoes exactly one of sha or documentRevisionId", () => {
    expect(reviewedCandidateEcho({ kind: "git_commit", sha: SHA, documentRevisionId: null })).toEqual({ sha: SHA });
    expect(reviewedCandidateEcho({ kind: "document_revision", sha: null, documentRevisionId: "rev" }))
      .toEqual({ documentRevisionId: "rev" });
    expect(reviewedCandidateEcho(null)).toBeNull();
    expect(reviewedCandidateEcho({ kind: "git_commit", sha: null, documentRevisionId: null })).toBeNull();
  });
});

describe("describeReviewRefusal", () => {
  const refuse = (code: string, details: Record<string, unknown> = {}) =>
    new ApiError("x", 422, { error: `Server sentence for ${code} with candidateSha`, code, details: { code, ...details } });

  it("uses plain words, not the server's sentence, for a known code, and reads the bound repositories", () => {
    const result = describeReviewRefusal(refuse("candidate_repository_required", { boundRepositories: ["github.com/a/b", "github.com/a/c"] }));
    expect(result).toEqual({
      message: "This task has several repositories. Choose the one the commit is in.",
      code: "candidate_repository_required",
      boundRepositories: ["github.com/a/b", "github.com/a/c"],
    });
  });

  it("plain words for a bare code", () => {
    const error = new ApiError("Request failed: 422", 422, { error: "candidate_required", code: "candidate_required" });
    expect(describeReviewRefusal(error).message).toContain("no commit or document revision");
  });

  it("keeps the two cases of candidate_required apart", () => {
    const none = describeReviewRefusal(refuse("candidate_required")).message;
    const unverifiable = describeReviewRefusal(refuse("candidate_required", { reason: "candidate_unverifiable" })).message;
    expect(none).toContain("no commit or document revision attached");
    expect(unverifiable).toContain("repository was not accepted");
    expect(unverifiable).not.toBe(none);
  });

  it("keeps the two cases of candidate_repository_unbound apart", () => {
    const noRepo = describeReviewRefusal(refuse("candidate_repository_unbound", { boundRepositories: [] })).message;
    // The server's real reply for a named repository that is not bound carries no list.
    const wrongRepo = describeReviewRefusal(refuse("candidate_repository_unbound")).message;
    expect(noRepo).toContain("no repository linked");
    expect(wrongRepo).toContain("not one of this task's repositories");
    expect(wrongRepo).not.toContain("no repository linked");
    expect(wrongRepo).not.toContain("from the list");
  });

  it.each(["candidate_unverifiable", "candidate_frozen", "candidate_ambiguous", "execution_state_changed", "candidate_document_invalid", "candidate_echo_mismatch"])(
    "has plain words for %s", (code) => {
      const message = describeReviewRefusal(refuse(code)).message;
      expect(message).not.toContain("Server sentence");
      expect(message).not.toMatch(/candidateSha|documentRevisionId|candidateRepository/);
    });

  it("shows the server's sentence only for an unknown code", () => {
    expect(describeReviewRefusal(refuse("something_new")).message).toBe("Server sentence for something_new with candidateSha");
  });

  it("recognises review refusals for the toast filter", () => {
    expect(isReviewCandidateRefusal(refuse("candidate_required"))).toBe(true);
    expect(isReviewCandidateRefusal(refuse("something_new"))).toBe(false);
    expect(isReviewCandidateRefusal(new Error("offline"))).toBe(false);
  });
});
