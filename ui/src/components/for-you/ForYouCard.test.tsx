// @vitest-environment jsdom
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AttentionItem } from "@paperclipai/shared";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionQueueRow } from "@/components/AttentionQueueRow";
import { ForYouCard } from "./ForYouCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ respond: vi.fn(), accept: vi.fn(), reject: vi.fn() }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true, userId: "me" }) }));
vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }), useOptionalToastActions: () => null }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", issuePrefix: "PAP" }, companies: [] }) }));
vi.mock("@/api/issues", () => ({ issuesApi: {
  listInteractions: async () => [], respondToInteraction: mocks.respond, acceptInteraction: mocks.accept, rejectInteraction: mocks.reject,
} }));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <span>{children}</span> }));

const at = new Date().toISOString();
const item = (kind: string, title: string, payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  id: `item-${kind}`, companyId: "company-1", sourceKind: "issue_thread_interaction", inlineResolvable: true, stale: null, shelf: false,
  subject: { kind: "interaction", id: "card-1", title, identifier: null, href: null, metadata: { kind, issueId: "issue-1" } },
  relatedIssue: { id: "issue-1", identifier: "PAP-7", title: "Shop", href: "/issues/PAP-7" },
  audience: { kind: "user", userId: "me", reason: "addressed", transferredByUserId: null }, whyNow: "", closeModes: [], decisionVerbs: [],
  activityAt: at, detail: null, decideBy: null, dismissal: null,
  interaction: {
    id: "card-1", companyId: "company-1", issueId: "issue-1", kind, status: "pending", title, summary: null, continuationPolicy: "wake_assignee",
    addresseeUserId: "me", createdByAgentId: "nora", createdAt: at, updatedAt: at, payload: { version: 1, ...payload },
  },
  ...overrides,
}) as unknown as AttentionItem;

const question = item("ask_user_questions", "Which shipping company?", { questions: [{
  id: "q", prompt: "Bosta is cheaper. Aramex is faster.", selectionMode: "single",
  options: [{ id: "b", label: "Bosta" }, { id: "a", label: "Aramex" }],
}] });
const removal = item("request_confirmation", "Remove the old video?", { prompt: "It makes the page slow.", acceptLabel: "Remove it", rejectLabel: "Keep it" }, {
  decisionVerbs: [{ id: "accept", label: "Remove it", description: "Accept the request." }, { id: "reject", label: "Keep it", description: "Reject the request." }],
});

describe("ForYouCard", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  const noop = () => {};

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });

  const render = (node: React.ReactNode) => act(async () => {
    root.render(<QueryClientProvider client={client}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>);
  });
  const card = (value: AttentionItem, open = true, onOpen: (item: AttentionItem) => void = noop) => (
    <ForYouCard item={value} companyId="company-1" open={open} onOpen={onOpen} onDismiss={noop} onSnooze={noop} onWithdraw={noop}
      onTransfer={noop} agentMap={new Map()} currentUserId="me" userLabelMap={new Map()} onAskAbout={noop} />
  );
  const times = (text: string) => container.textContent!.split(text).length - 1;
  const actions = () => [...container.querySelectorAll<HTMLButtonElement>("[data-decision-footer] button")];

  it("shows a question once, without record labels, and sends one answer", async () => {
    await render(card(question));
    expect(times("Which shipping company?")).toBe(1);
    expect(times("Bosta is cheaper.")).toBe(1);
    expect(container.textContent).not.toMatch(/pending|ask user|addressed|for you|optional|required|question 1|submit once|why me/i);
    expect(container.querySelector("[data-needs-you-panel]")!.className).not.toContain("bg-background");
    expect(actions().map((button) => button.textContent)).toEqual(["Send answer", "Cancel question"]);
    expect(actions()[0]!.disabled).toBe(true);
    expect(actions()[1]!.dataset.variant).toBe("ghost");
    await act(async () => [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find((option) => option.textContent === "Aramex")!.click());
    await act(async () => actions()[0]!.click());
    expect(mocks.respond).toHaveBeenCalledWith("issue-1", "card-1", { answers: [{ questionId: "q", optionIds: ["a"] }] });
  });

  it("lets each question and option take its own direction", async () => {
    await render(card(question));
    expect(container.querySelector("[data-decision-prompt]")!.getAttribute("dir")).toBe("auto");
    expect([...container.querySelectorAll('[role="radio"]')].every((option) => option.getAttribute("dir") === "auto")).toBe(true);
  });

  it("keeps a longer form closed until asked for", async () => {
    const onOpen = vi.fn();
    await render(card(question, false, onOpen));
    expect(container.querySelector('[role="radio"]')).toBeNull();
    expect(actions().map((button) => button.textContent)).toEqual(["Answer"]);
    await act(async () => actions()[0]!.click());
    expect(onOpen).toHaveBeenCalledWith(question);
  });

  it("puts the main action first and marks only the harmful choice red", async () => {
    await render(card(removal, false));
    expect(times("Remove the old video?")).toBe(1);
    expect(actions().map((button) => [button.textContent, button.dataset.variant])).toEqual([["Remove it", "destructive"], ["Keep it", "outline"]]);
    await act(async () => actions()[1]!.click());
    expect(mocks.reject).toHaveBeenCalled();
    expect(mocks.accept).not.toHaveBeenCalled();
  });

  it("uses the same colours in a collapsed Decisions row", async () => {
    await render(<AttentionQueueRow item={removal} companyId="company-1" expanded={false} onToggleExpand={noop} onDismiss={noop} currentUserId="me" />);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Decision actions"] button')];
    expect(buttons.map((button) => [button.textContent, button.dataset.variant])).toEqual([["Keep it", "outline"], ["Remove it", "destructive"]]);
  });

  it("says that a task is stuck and what to do, without empty counts", async () => {
    await render(card(item("x", "Photos", {}, {
      sourceKind: "blocker_attention", inlineResolvable: false, interaction: null, whyNow: "Blocks 0 tasks and needs human attention.",
      subject: { kind: "issue", id: "issue-1", title: "Take new photos", identifier: "PAP-7", href: "/issues/PAP-7", metadata: {} },
      relatedIssue: null, detail: { kind: "blocker", blockingIssue: null, blockedTaskCount: 0, images: [] },
    })));
    expect(container.textContent).toContain("PAP-7 is stuckTake new photosOpen PAP-7 and choose who does it.");
    expect(container.textContent).not.toMatch(/0 tasks|blocked dependency|no owner/i);
    expect(container.querySelector("[data-decision-footer] a")!.textContent).toBe("Open PAP-7");
  });
});
