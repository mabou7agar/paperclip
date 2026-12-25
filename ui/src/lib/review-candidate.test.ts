import { describe, expect, it } from "vitest";
import { ApiError } from "../api/api-error";
import { buildReviewSubmitUpdate, describeReviewRefusal, reviewedCandidateEcho } from "./review-candidate";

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
  it("uses the server's sentence and reads the bound repositories", () => {
    const error = new ApiError("x", 422, {
      error: "This task has several repositories. Name the one the commit is in with candidateRepository.",
      code: "candidate_repository_required",
      details: { code: "candidate_repository_required", boundRepositories: ["github.com/a/b", "github.com/a/c"] },
    });
    expect(describeReviewRefusal(error)).toEqual({
      message: "This task has several repositories. Name the one the commit is in with candidateRepository.",
      code: "candidate_repository_required",
      boundRepositories: ["github.com/a/b", "github.com/a/c"],
    });
  });

  it("falls back to plain words for a bare code", () => {
    const error = new ApiError("Request failed: 422", 422, { error: "candidate_required", code: "candidate_required" });
    expect(describeReviewRefusal(error).message).toContain("no commit or document revision");
  });
});
