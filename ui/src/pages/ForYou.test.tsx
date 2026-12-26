// @vitest-environment jsdom
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, AttentionItem, WebPushStatus } from "@paperclipai/shared";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { ConnectivityProvider, createConnectivityStore } from "@/lib/connectivity";
import { ForYou } from "./ForYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  attention: vi.fn(), summaries: vi.fn(), list: vi.fn(), listCompact: vi.fn(), runs: vi.fn(),
  push: vi.fn(), startChat: vi.fn(), requestPermission: vi.fn(), agents: [] as unknown[],
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", issuePrefix: "PAP" }, companies: [] }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true, userId: "me" }) }));
vi.mock("@/hooks/usePageContentReady", () => ({ usePageContentReady: () => {} }));
vi.mock("@/hooks/useAgentChatNavigation", () => ({ useStartAgentChat: () => mocks.startChat }));
vi.mock("@/hooks/useCompanyLiveRunsQuery", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return { useCompanyLiveRunsQuery: () => useQuery({ queryKey: ["runs"], queryFn: mocks.runs }) };
});
vi.mock("@/lib/company-agents-query", () => ({
  companyAgentsQuery: () => ({ queryKey: ["agents"], queryFn: async () => mocks.agents }),
}));
vi.mock("@/api/attention", () => ({ attentionApi: { list: mocks.attention } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: async () => ({ users: [] }) } }));
vi.mock("@/api/webPush", () => ({ webPushApi: { status: mocks.push } }));
vi.mock("@/api/issues", () => ({ issuesApi: { summaries: mocks.summaries, list: mocks.list, listCompact: mocks.listCompact } }));
vi.mock("@/components/for-you/ForYouCard", () => ({
  ForYouCard: ({ item, open, onOpen, onAskAbout }: { item: AttentionItem; open: boolean; onOpen: (item: AttentionItem) => void; onAskAbout: (item: AttentionItem) => void }) => (
    <article id={`attention-row-${item.id}`} data-expanded={open}>
      {item.subject.title}
      <button type="button" onClick={() => onOpen(item)}>Answer</button>
      <button type="button" onClick={() => onAskAbout(item)}>Ask about this</button>
    </article>
  ),
}));

const card = (id: string, overrides: Partial<AttentionItem> = {}) => ({
  id: `item-${id}`, companyId: "company-1", sourceKind: "issue_thread_interaction", inlineResolvable: true, stale: null, shelf: false,
  subject: { kind: "interaction", id, title: `Card ${id}`, identifier: null, href: null, metadata: { kind: "ask_user_questions" } },
  relatedIssue: { id: `issue-${id}`, identifier: "PAP-7", title: "Launch", href: "/issues/PAP-7" },
  obligationKey: null, obligationLeadId: null, ...overrides,
}) as unknown as AttentionItem;

const feed = (items: AttentionItem[]) => ({
  companyId: "company-1", generatedAt: "2026-07-01T00:00:00Z", items, totalCount: items.length,
  deskBadgeCount: items.length, viewCounts: { mine: items.length, unassigned: 0, company: 0, archived: 0, all: 0 }, countsBySourceKind: {},
});

describe("ForYou", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let mine: AttentionItem[];
  let unassigned: AttentionItem[];

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("Notification", { permission: "default", requestPermission: mocks.requestPermission });
    mine = [];
    unassigned = [];
    mocks.agents = [{ id: "nora", companyId: "company-1", name: "Nora", role: "ceo", status: "idle", reportsTo: null } as unknown as Agent];
    mocks.attention.mockImplementation(async (_id: string, { view }: { view: string }) => feed(view === "mine" ? mine : unassigned));
    mocks.push.mockResolvedValue({ enabled: false, publicKey: null, devices: [] } satisfies WebPushStatus);
    mocks.runs.mockResolvedValue([]);
    mocks.list.mockResolvedValue([]);
    mocks.listCompact.mockResolvedValue([]);
    mocks.summaries.mockResolvedValue([]);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  async function open(path = "/PAP/for-you", store = createConnectivityStore({ browserOnline: true })) {
    await act(async () => {
      root.render(
        <ConnectivityProvider store={store}>
          <QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><ForYou /></MemoryRouter></QueryClientProvider>
        </ConnectivityProvider>,
      );
    });
    await settle();
  }
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const button = (name: string) => [...container.querySelectorAll("button")].find((item) => item.textContent?.includes(name))!;
  const headings = () => [...container.querySelectorAll("h2")].map((item) => item.textContent);

  it("says so when nothing waits, and keeps the parts in order", async () => {
    await open();
    expect(container.textContent).toContain("Nothing is waiting for you.");
    expect(container.textContent).toContain("No agent is working right now.");
    expect(headings()).toEqual(["Waiting for you", "Ask", "Happening now", "Finished recently"]);
  });

  it("opens the first card and shows more on request", async () => {
    mine = ["1", "2", "3", "4", "5", "6"].map((id) => card(id));
    await open();
    expect(headings()[0]).toBe("Waiting for you6");
    expect([...container.querySelectorAll("article")].map((item) => item.dataset.expanded)).toEqual(["true", "false", "false", "false", "false"]);
    await act(async () => button("Show more (1)").click());
    expect(container.querySelectorAll("article")).toHaveLength(6);
  });

  it("keeps Ask and Happening now above the requests for anyone, and shows three of those first", async () => {
    unassigned = ["1", "2", "3", "4"].map((id) => card(id));
    await open();
    expect(headings().slice(0, 4)).toEqual(["Waiting for you", "Ask", "Happening now", "Waiting for anyone4"]);
    expect(container.querySelectorAll("article")).toHaveLength(3);
    await act(async () => button("4 requests wait for anyone").click());
    expect(document.activeElement?.id).toBe("for-you-unassigned");
    await act(async () => button("Show all (4)").click());
    expect(container.querySelectorAll("article")).toHaveLength(4);
  });

  it("opens the card a notification points to, also one that waits for anyone", async () => {
    mine = [card("1")];
    unassigned = [card("9")];
    await open("/PAP/for-you?card=issue_thread_interaction%3A9&task=PAP-7");
    expect(container.querySelector<HTMLElement>("#attention-row-item-9")!.dataset.expanded).toBe("true");
    expect(container.querySelector<HTMLElement>("#attention-row-item-1")!.dataset.expanded).toBe("false");
    expect(container.querySelector("[data-card-gone]")).toBeNull();
  });

  it("explains a notification whose card was answered meanwhile", async () => {
    await open("/PAP/for-you?card=approval%3Agone&task=PAP-7");
    const note = container.querySelector("[data-card-gone]")!;
    expect(note.textContent).toContain("no longer waiting");
    expect(note.querySelector("a")!.getAttribute("href")).toBe("/PAP/issues/PAP-7");
  });

  it("asks about a card with its task named, through the agent chat", async () => {
    mine = [card("1")];
    mocks.startChat.mockRejectedValueOnce(new ApiError("Down", 500, null)).mockResolvedValue(undefined);
    await open();
    await act(async () => button("Ask about this").click());
    const field = container.querySelector("textarea")!;
    expect(document.activeElement).toBe(field);
    expect(container.querySelector("[data-ask-subject]")!.textContent).toContain("About PAP-7: Launch");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Why?");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Send").click());
    await settle();
    expect(container.textContent).toContain("Your question was not sent.");
    expect(field.value).toBe("Why?");
    await act(async () => button("Send").click());
    await settle();
    const [first, second] = mocks.startChat.mock.calls.map(([message]) => message);
    expect(first).toMatchObject({ agent: { id: "nora" }, body: "About PAP-7: Launch\n\nWhy?" });
    expect(second.clientRequestId).toBe(first.clientRequestId);
    expect(field.value).toBe("");
  });

  it("offers to sign in again when the server refuses the session", async () => {
    mocks.attention.mockRejectedValue(new ApiError("Unauthorized", 401, null));
    await open();
    expect([...container.querySelectorAll("a")].find((link) => link.textContent === "Sign in again")).toBeTruthy();
    expect(container.textContent).not.toContain("Nothing is waiting for you.");
  });

  it("offers a retry when the list cannot be read", async () => {
    mocks.attention.mockRejectedValue(new ApiError("Broken", 500, null));
    await open();
    expect(container.textContent).not.toContain("Nothing is waiting for you.");
    expect(container.querySelector('section[aria-labelledby="for-you-waiting"] button')).not.toBeNull();
  });

  it("does not claim that nothing waits while offline with nothing loaded", async () => {
    mocks.attention.mockRejectedValue(new TypeError("Failed to fetch"));
    await open("/PAP/for-you", createConnectivityStore({ browserOnline: false }));
    expect(container.textContent).not.toContain("Nothing is waiting for you.");
    expect(container.querySelector('[data-testid="for-you-skeleton"]')).not.toBeNull();
  });

  it("never asks for permission by itself, and says when the server has no keys", async () => {
    await open();
    expect(container.querySelector('[data-notifications-prompt]')).toBeTruthy();
    expect(mocks.requestPermission).not.toHaveBeenCalled();
  });
});
