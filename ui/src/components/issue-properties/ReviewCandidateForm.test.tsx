// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/api-error";
import { issuesApi } from "../../api/issues";
import { ReviewCandidateForm } from "./ReviewCandidateForm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = "c".repeat(40);
const REVISION_ID = "77777777-7777-4777-8777-777777777777";

function setValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

describe("ReviewCandidateForm", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  function render(onSubmit: (data: Record<string, unknown>) => Promise<unknown>, onCancel = vi.fn()) {
    act(() => {
      root.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ReviewCandidateForm issue={{ id: "issue-1" }} stageType="review" onSubmit={onSubmit} onCancel={onCancel} />
        </QueryClientProvider>,
      );
    });
    return onCancel;
  }

  it("submits a commit with the full SHA and closes", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const onCancel = render(onSubmit);
    act(() => setValue(q("review-candidate-sha") as HTMLInputElement, SHA));
    await act(async () => { q("review-candidate-submit")!.click(); });
    expect(onSubmit).toHaveBeenCalledWith({
      status: "in_review",
      reviewRequest: { instructions: `Review commit ${SHA}`, candidateSha: SHA },
    });
    expect(onCancel).toHaveBeenCalled();
  });

  it("does not send a short SHA", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(onSubmit);
    act(() => setValue(q("review-candidate-sha") as HTMLInputElement, "abc"));
    await act(async () => { q("review-candidate-submit")!.click(); });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(q("review-candidate-error")?.textContent).toContain("40-character");
  });

  it("shows the refusal in plain words and offers the bound repositories to choose from", async () => {
    const refusal = new ApiError("x", 422, {
      error: "This task has several repositories. Name the one the commit is in with candidateRepository.",
      code: "candidate_repository_required",
      details: { code: "candidate_repository_required", boundRepositories: ["github.com/a/b", "github.com/a/c"] },
    });
    const onSubmit = vi.fn()
      .mockRejectedValueOnce(refusal)
      .mockResolvedValueOnce(undefined);
    const onCancel = render(onSubmit);
    act(() => setValue(q("review-candidate-sha") as HTMLInputElement, SHA));
    await act(async () => { q("review-candidate-submit")!.click(); });
    expect(q("review-candidate-error")?.textContent).toBe("This task has several repositories. Choose the one the commit is in.");
    expect(onCancel).not.toHaveBeenCalled();

    const select = q("review-candidate-repository") as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect([...select.options].map((o) => o.value)).toEqual(["", "github.com/a/b", "github.com/a/c"]);
    act(() => setValue(select, "github.com/a/c"));
    expect(q("review-candidate-repository-full")?.textContent).toBe("github.com/a/c");
    expect(q("review-candidate-sha")!.tagName).toBe("TEXTAREA");
    await act(async () => { q("review-candidate-submit")!.click(); });
    expect(onSubmit).toHaveBeenLastCalledWith({
      status: "in_review",
      reviewRequest: { instructions: `Review commit ${SHA}`, candidateSha: SHA },
      candidateRepository: "github.com/a/c",
    });
    expect(onCancel).toHaveBeenCalled();
  });

  it("submits a document revision chosen from the task's documents", async () => {
    vi.spyOn(issuesApi, "listDocuments").mockResolvedValue([{ key: "plan", title: "Plan" }] as never);
    vi.spyOn(issuesApi, "listDocumentRevisions").mockResolvedValue(
      [{ id: REVISION_ID, revisionNumber: 3, changeSummary: "Fix scope" }] as never,
    );
    const onSubmit = vi.fn(async () => undefined);
    render(onSubmit);
    await act(async () => { (q("review-candidate-kind-document") as HTMLInputElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const select = q("review-candidate-revision") as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["", REVISION_ID]);
    act(() => setValue(select, REVISION_ID));
    await act(async () => { q("review-candidate-submit")!.click(); });
    expect(onSubmit).toHaveBeenCalledWith({ status: "in_review", documentRevisionId: REVISION_ID });
  });

  it("shows plain words when a document revision is refused", async () => {
    vi.spyOn(issuesApi, "listDocuments").mockResolvedValue([{ key: "plan", title: null }] as never);
    vi.spyOn(issuesApi, "listDocumentRevisions").mockResolvedValue([{ id: REVISION_ID, revisionNumber: 1 }] as never);
    const onSubmit = vi.fn().mockRejectedValue(new ApiError("x", 422, {
      error: "documentRevisionId must be a revision of a document on this task.",
      code: "candidate_document_invalid",
      details: { code: "candidate_document_invalid" },
    }));
    render(onSubmit);
    await act(async () => { (q("review-candidate-kind-document") as HTMLInputElement).click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    act(() => setValue(q("review-candidate-revision") as HTMLSelectElement, REVISION_ID));
    await act(async () => { q("review-candidate-submit")!.click(); });
    expect(q("review-candidate-error")?.textContent).toBe("That revision is not a revision of a document on this task. Choose one from the list.");
  });
});
