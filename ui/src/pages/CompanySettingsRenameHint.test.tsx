// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/lib/queryKeys";
import { CompanySettings } from "./CompanySettings";

const mockCompaniesApi = vi.hoisted(() => ({
  update: vi.fn(),
  archive: vi.fn(),
}));

const mockAssetsApi = vi.hoisted(() => ({
  uploadCompanyLogo: vi.fn(),
}));

const mockSetBreadcrumbs = vi.hoisted(() => vi.fn());
const mockSetSelectedCompanyId = vi.hoisted(() => vi.fn());

const SELECTED_COMPANY = {
  id: "company-1",
  name: "Acme Robotics",
  description: null,
  status: "active",
  issuePrefix: "ACM",
  brandColor: null,
  logoUrl: null,
  attachmentMaxBytes: null,
  requireBoardApprovalForNewAgents: false,
  interactionResolverGovernance: {},
};

vi.mock("../api/companies", () => ({ companiesApi: mockCompaniesApi }));
vi.mock("../api/assets", () => ({ assetsApi: mockAssetsApi }));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [SELECTED_COMPANY],
    selectedCompany: SELECTED_COMPANY,
    selectedCompanyId: SELECTED_COMPANY.id,
    setSelectedCompanyId: mockSetSelectedCompanyId,
  }),
}));

vi.mock("../components/decision-models/DecisionModelSettings", () => ({
  DecisionModelSettingsSection: () => <div data-testid="decision-model-settings" />,
}));

vi.mock("../components/ai-connections/CompanyPhaseRoutingSettings", () => ({
  CompanyPhaseRoutingSettings: () => <div data-testid="phase-routing-settings" />,
}));

// Upstream's billing-policy and emergency-stop cards own their own queries and
// are not part of what this test covers.
vi.mock("../components/CompanyAiBillingPolicyCard", () => ({
  CompanyAiBillingPolicyCard: () => null,
}));

vi.mock("../components/CompanyEmergencyStopCard", () => ({
  CompanyEmergencyStopCard: () => null,
}));

// Both panels below the name field own their own queries and are not part of
// what this test covers.
vi.mock("../components/InteractionGovernancePanel", () => ({
  InteractionGovernancePanel: () => null,
  applyGovernanceChange: (governance: unknown) => governance,
}));

vi.mock("./InstanceGeneralSettings", () => ({
  InstanceGeneralSettings: () => null,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const CLOUD_HEALTH = {
  status: "ok" as const,
  cloud: {
    managed: true as const,
    managedBy: "paperclip-cloud" as const,
    stackSlug: "acme-labs",
    cloudBaseUrl: "https://cloud.example.test",
  },
};

const SELF_HOSTED_HEALTH = { status: "ok" as const, cloud: null };

const RENAME_HINT =
  "Renaming can change this company's task ID prefix. Existing task IDs are renumbered and old task links stop resolving.";

describe("CompanySettings rename hint", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
  });

  function render(health: unknown, enableFastResponses = true, queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })) {
    // CloudAccessGate owns the health fetch in the app; seeding the cache is how
    // useCloudInstance sees a managed instance under test.
    queryClient.setQueryData(queryKeys.health, health);
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, { enableFastResponses });
    const root = createRoot(container);
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter>
              <CompanySettings />
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    return root;
  }

  function hintText() {
    return Array.from(container.querySelectorAll("p")).find(
      (element) => element.textContent?.trim() === RENAME_HINT,
    );
  }

  it.each([false, true])("keeps decision setup out of General regardless of the fast response flag (%s)", (enabled) => {
    const root = render(SELF_HOSTED_HEALTH, enabled);
    expect(container.querySelector("[data-testid=decision-model-settings]")).toBeNull();
    flushSync(() => root.unmount());
  });

  it("warns that a rename re-keys task IDs on a managed instance", () => {
    const root = render(CLOUD_HEALTH);
    expect(hintText()).toBeDefined();
    flushSync(() => root.unmount());
  });

  it("stays silent on a self-hosted instance, where a rename keeps the prefix", () => {
    const root = render(SELF_HOSTED_HEALTH);
    expect(hintText()).toBeUndefined();
    flushSync(() => root.unmount());
  });

  it("keeps routing unique across refreshes and decision models on the connections page", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = render(SELF_HOSTED_HEALTH, false, client);
    try {
      for (let i = 0; i < 4; i++) {
        flushSync(() => client.setQueryData(queryKeys.health, i % 2 ? SELF_HOSTED_HEALTH : CLOUD_HEALTH));
        await new Promise(resolve => setTimeout(resolve, 0));
        flushSync(() => {});
        expect(container.querySelectorAll("[data-testid=phase-routing-settings]")).toHaveLength(1);
        // Upstream moved decision-model settings to CompanyConnections. Do not
        // restore a second panel while retaining the fork's routing controls.
        expect(container.querySelectorAll("[data-testid=decision-model-settings]")).toHaveLength(0);
      }
    } finally { flushSync(() => root.unmount()); client.clear(); }
  });
});
