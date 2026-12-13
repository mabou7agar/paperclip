import { describe, expect, it } from "vitest";
import type { TrustPresetResolution } from "./trust-preset-resolver.js";
import { assertLowTrustWorkspaceIsolation, isLowTrustSourcedIssue, isRestrictedSafeRun } from "./low-trust-runtime-containment.js";
import { RESTRICTED_SAFE_TOOL_NAMES, isRestrictedSafeAgent, restrictedToolAllowList } from "./restricted-agents.js";
import { conversationAgentId, endpointServesAgent, endpointServingAgentIds } from "./chat-channels/customer-agent.js";
import { customerAgentGuidance, customerNeutralLine, staffAgentGuidance, withCustomerAgentGuidance, withStaffAgentGuidance } from "./chat-channels/customer-agent-guidance.js";
import { customerMilestoneText } from "./chat-run-publications.js";
import { customerToolsFor, staffDatabaseToolsFor } from "../routes/support-tools.js";
import type { SupportToolContext } from "./customer-platform/support-tools.js";
import { resolvePlatformProfile } from "./customer-platform/platform-api.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const ISSUE = "22222222-2222-4222-8222-222222222222";
const ASSIGNED = "33333333-3333-4333-8333-333333333333";
const CUSTOMER = "44444444-4444-4444-8444-444444444444";

const restricted = { adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["academy_info", "file_customer_request"] } } };
const lowTrust: TrustPresetResolution = {
  kind: "low_trust_review",
  preset: "low_trust_review",
  boundary: { mode: "low_trust_review", companyId: COMPANY, rootIssueId: ISSUE, issueIds: [ISSUE], allowedAgentIds: [ASSIGNED, CUSTOMER] },
  sourcePresets: {},
} as TrustPresetResolution;
const issue = { companyId: COMPANY, id: ISSUE, projectId: null };
const noSandbox = { isolatedWorkspacesEnabled: false, effectiveExecutionWorkspaceMode: "shared_workspace", selectedEnvironmentDriver: "local" };

describe("restricted agents", () => {
  it("is restricted-safe only for claude_local limited to the customer tools", () => {
    expect(isRestrictedSafeAgent(restricted)).toBe(true);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["academy_info"] } } })).toBe(true);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["academy_info", "file_customer_request", "academy_action"] } } })).toBe(true);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["academy_action", "osarh_db_query"] } } })).toBe(false);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: [] } } })).toBe(true);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["academy_info", "osarh_db_query"] } } })).toBe(false);
    expect(isRestrictedSafeAgent({ adapterType: "codex_local", adapterConfig: restricted.adapterConfig })).toBe(false);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: {} })).toBe(false);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: "academy_info" } } })).toBe(false);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["Bash(*)"] } } })).toBe(false);
    expect(restrictedToolAllowList({ restrictedTools: { allow: ["academy_info", "academy_info"] } })).toEqual(["academy_info"]);
  });

  it("treats the new tool names like the old ones, and still accepts the old ones", () => {
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["account_info", "file_customer_request", "account_action"] } } })).toBe(true);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["account_info", "academy_action"] } } })).toBe(true);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["account_info", "customer_db_execute"] } } })).toBe(false);
  });

  it("keeps an agent allowed the staff-mode lookups (read-only queries, schema) restricted-safe", () => {
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["account_info", "customer_db_query", "customer_db_schema"] } } })).toBe(true);
    expect(staffAgentGuidance()).toMatch(/customer_db_query/);
    expect(staffAgentGuidance()).toMatch(/look it up yourself right away/);
    expect(customerAgentGuidance()).not.toContain("customer_db_query");
  });

  it("keeps an agent allowed plan_options restricted-safe", () => {
    expect(RESTRICTED_SAFE_TOOL_NAMES.has("plan_options")).toBe(true);
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["account_info", "plan_options", "file_customer_request"] } } })).toBe(true);
  });

  it("keeps an agent allowed ask_database_admin (staff mode only) restricted-safe", () => {
    expect(isRestrictedSafeAgent({ adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["account_info", "file_customer_request", "account_action", "ask_database_admin"] } } })).toBe(true);
  });
});

describe("low-trust containment", () => {
  it("lets a restricted-safe customer run start without a sandbox, inside the boundary", async () => {
    expect(isRestrictedSafeRun(restricted)).toBe(true);
    await expect(assertLowTrustWorkspaceIsolation({ resolution: lowTrust, issue, agent: restricted, ...noSandbox })).resolves.toBeUndefined();
  });

  it("keeps the sandbox requirement for every other agent", async () => {
    for (const agent of [undefined, null, { adapterType: "claude_local", adapterConfig: {} },
      { adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["academy_info", "osarh_db_query"] } } },
      { adapterType: "codex_local", adapterConfig: restricted.adapterConfig }]) {
      await expect(assertLowTrustWorkspaceIsolation({ resolution: lowTrust, issue, agent, ...noSandbox }))
        .rejects.toMatchObject({ details: { code: "low_trust_isolation_unavailable" } });
    }
  });

  it("still refuses a restricted run outside the trust boundary, and denied resolutions", async () => {
    await expect(assertLowTrustWorkspaceIsolation({ resolution: lowTrust, issue: { companyId: COMPANY, id: "55555555-5555-4555-8555-555555555555", projectId: null }, agent: restricted, ...noSandbox }))
      .rejects.toMatchObject({ details: { code: "low_trust_boundary_mismatch" } });
    await expect(assertLowTrustWorkspaceIsolation({ resolution: lowTrust, issue: null, agent: restricted, ...noSandbox }))
      .rejects.toMatchObject({ details: { code: "low_trust_boundary_mismatch" } });
    const denied = { kind: "denied", reason: "invalid_policy", source: null, detail: "Denied", sourcePresets: {} } as unknown as TrustPresetResolution;
    await expect(assertLowTrustWorkspaceIsolation({ resolution: denied, issue, agent: restricted, ...noSandbox })).rejects.toMatchObject({ status: 422 });
  });

  it("recognises customer-sourced tasks", () => {
    expect(isLowTrustSourcedIssue({ sourceTrust: { preset: "low_trust_review" } })).toBe(true);
    expect(isLowTrustSourcedIssue({ executionPolicy: { authorizationPolicy: { trustPreset: "low_trust_review" } } })).toBe(true);
    expect(isLowTrustSourcedIssue({ sourceTrust: null, executionPolicy: null })).toBe(false);
  });
});

describe("customer agent routing", () => {
  const endpoint = { provider: "whatsapp", assignedAgentId: ASSIGNED, setup: { customerAgentId: CUSTOMER } };

  it("sends client groups and customers' direct chats to the customer agent, staff to the assigned agent", () => {
    expect(conversationAgentId(endpoint, { clientGroup: true, customerSender: true, isDirectMessage: false })).toBe(CUSTOMER);
    expect(conversationAgentId(endpoint, { clientGroup: true, customerSender: false, isDirectMessage: false })).toBe(CUSTOMER);
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: true, isDirectMessage: true })).toBe(CUSTOMER);
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: false, isDirectMessage: true })).toBe(ASSIGNED);
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: true, isDirectMessage: false })).toBe(ASSIGNED);
    expect(conversationAgentId({ ...endpoint, setup: {} }, { clientGroup: true, customerSender: true, isDirectMessage: false })).toBe(ASSIGNED);
    expect(conversationAgentId({ ...endpoint, provider: "slack" }, { clientGroup: true, customerSender: true, isDirectMessage: false })).toBe(ASSIGNED);
  });

  it("accepts only the channel's own agents", () => {
    expect(endpointServesAgent(endpoint, ASSIGNED)).toBe(true);
    expect(endpointServesAgent(endpoint, CUSTOMER)).toBe(true);
    expect(endpointServesAgent(endpoint, "66666666-6666-4666-8666-666666666666")).toBe(false);
    expect(endpointServesAgent({ ...endpoint, setup: { customerAgentId: "not-a-uuid" } }, "not-a-uuid")).toBe(false);
    expect(endpointServingAgentIds(endpoint)).toEqual([ASSIGNED, CUSTOMER]);
  });
});

describe("customer-facing messages", () => {
  it("never shows status, names or admin instructions; a failed turn gets one neutral line in the customer's language", () => {
    expect(customerMilestoneText("queued", "hi")).toBeNull();
    expect(customerMilestoneText("working", "hi")).toBeNull();
    expect(customerMilestoneText("waiting_for_input", "hi")).toBeNull();
    expect(customerMilestoneText("failed", "Is SMS enabled?")).toBe("Thanks, our team will get back to you here.");
    expect(customerMilestoneText("failed", "هل الاكادميه مفعل بها ارسال sms")).toBe(customerNeutralLine("مرحبا"));
    expect(customerNeutralLine("مرحبا")).toMatch(/[؀-ۿ]/);
    for (const text of [customerNeutralLine(null), customerNeutralLine("مرحبا")]) {
      expect(text).not.toMatch(/Paperclip|admin|queued|working|agent/i);
    }
  });

  it("tells the customer agent its role without naming internals", () => {
    expect(withCustomerAgentGuidance("## Client group\nX")).toContain("## Customer support");
    expect(customerAgentGuidance()).toContain("account_info");
    expect(customerAgentGuidance()).toContain("file_customer_request");
    expect(customerAgentGuidance()).toContain("account_action");
    expect(customerAgentGuidance()).not.toMatch(/osarh/i);
    expect(customerAgentGuidance()).toMatch(/their own plain yes/);
    expect(customerAgentGuidance()).toMatch(/Never call request again for a yes or no/);
    expect(customerAgentGuidance()).toMatch(/As soon as they agree, call file_customer_request/);
    expect(customerAgentGuidance()).toMatch(/never your reasoning/);
    expect(staffAgentGuidance()).toMatch(/never your reasoning/);
    expect(customerAgentGuidance()).not.toMatch(/Herm[ae]s/i);
    // Customer guidance never mentions the staff-only tool.
    expect(customerAgentGuidance()).not.toContain("ask_database_admin");
  });

  it("tells both sections to read plan options, file the chosen plan upgrade at once, and never promise the change", () => {
    for (const text of [customerAgentGuidance(), staffAgentGuidance()]) {
      expect(text).toContain("plan_options");
      expect(text).toMatch(/kind \"plan_upgrade\"|kind "plan_upgrade"/);
      expect(text).toContain("packageId and pricePeriod");
      expect(text).toMatch(/immediately call file_customer_request/);
      expect(text).toMatch(/never say the plan has changed/i);
    }
    expect(staffAgentGuidance()).toMatch(/plan_options with its accountId/);
  });

  it("gives staff mode its own section: team member, any account, topics, confirmation, the administrator, no secrets or code", () => {
    const text = withStaffAgentGuidance("## Direct chat\nX");
    expect(text).toContain("## Team support (staff mode)");
    expect(text).not.toContain("## Customer support");
    expect(staffAgentGuidance()).toMatch(/talking to a team member/);
    expect(staffAgentGuidance()).toContain("accountId");
    expect(staffAgentGuidance()).toContain("account_info");
    expect(staffAgentGuidance()).toContain("account_action");
    expect(staffAgentGuidance()).toContain("ask_database_admin");
    expect(staffAgentGuidance()).toMatch(/Never reveal phone numbers/);
    expect(staffAgentGuidance()).toMatch(/code, repositories or internal tasks/);
    expect(staffAgentGuidance()).not.toMatch(/Herm[ae]s|osarh|paperclip/i);
  });
});

describe("tool exposure", () => {
  const base: SupportToolContext = {
    companyId: COMPANY, agentId: CUSTOMER, runId: "77777777-7777-4777-8777-777777777777",
    issue: { id: ISSUE, identifier: "OSA-1", title: "t", projectId: null, sourceTrust: { preset: "low_trust_review" }, executionPolicy: null },
    agent: { id: CUSTOMER, name: "Customer Support", ...restricted },
    allowedTools: ["academy_info", "file_customer_request"], restricted: true, conversation: null, clientGroup: null, wakeCommentId: null,
  };

  it("offers customer tools only from the agent's allow list", () => {
    expect(customerToolsFor(base).map((tool) => tool.name)).toEqual(["academy_info", "file_customer_request"]);
    expect(customerToolsFor({ ...base, allowedTools: ["academy_info"] }).map((tool) => tool.name)).toEqual(["academy_info"]);
    expect(customerToolsFor({ ...base, allowedTools: [] })).toEqual([]);
    expect(customerToolsFor({ ...base, allowedTools: ["academy_info", "file_customer_request", "academy_action"] }).map((tool) => tool.name))
      .toEqual(["academy_info", "file_customer_request", "academy_action"]);
    expect(customerToolsFor({ ...base, allowedTools: ["account_info", "file_customer_request", "account_action"] }).map((tool) => tool.name))
      .toEqual(["account_info", "file_customer_request", "account_action"]);
  });

  it("builds customer tool descriptions and enums from the company's profile", () => {
    const profile = resolvePlatformProfile({
      settingsPath: "/x/{accountId}",
      accountNoun: { en: "school", ar: "المدرسة" },
      actions: [{ id: "notifications", label: { en: "notifications", ar: "الإشعارات" } }],
      infoTopics: [{ id: "plan", description: "The school's plan", queries: [{ name: "plan", scope: "central", sql: "SELECT 1 AS one FROM plans WHERE id = ?" }] }],
    });
    const [info, action] = customerToolsFor({ ...base, allowedTools: ["account_info", "account_action"] }, profile);
    expect(info!.description).toContain("school");
    expect((info!.inputSchema.properties.question as { enum: string[] }).enum).toEqual(["plan"]);
    expect((action!.inputSchema.properties.setting as { enum: string[] }).enum).toEqual(["notifications"]);
    for (const tool of [info!, action!]) expect(tool.description).not.toMatch(/osarh|academ/i);
  });

  it("never offers database queries to a restricted agent, an unlisted agent or a customer-sourced task", () => {
    expect(staffDatabaseToolsFor(base, [CUSTOMER])).toEqual([]);
    const staff = { ...base, agentId: ASSIGNED, restricted: false, allowedTools: [], issue: { ...base.issue, sourceTrust: null } };
    expect(staffDatabaseToolsFor(staff, [])).toEqual([]);
    expect(staffDatabaseToolsFor(staff, [ASSIGNED]).map((tool) => tool.name)).toEqual(["customer_db_query", "customer_db_schema", "account_info"]);
    expect(staffDatabaseToolsFor({ ...staff, issue: { ...staff.issue, sourceTrust: { preset: "low_trust_review" } } }, [ASSIGNED])).toEqual([]);
  });
});

describe("phase routing and restricted agents", () => {
  it("never phase-routes a restricted agent, even with a malformed allow list", async () => {
    const { phaseRoutingAppliesTo } = await import("./restricted-agents.js");
    expect(phaseRoutingAppliesTo({ adapterConfig: { model: "x" } })).toBe(true);
    expect(phaseRoutingAppliesTo({ adapterConfig: null })).toBe(true);
    expect(phaseRoutingAppliesTo({ adapterConfig: { restrictedTools: { allow: ["academy_info", "file_customer_request"] } } })).toBe(false);
    expect(phaseRoutingAppliesTo({ adapterConfig: { restrictedTools: { allow: "bad" } } })).toBe(false);
  });

  it("skips phase routing for an agent that opts out", async () => {
    const { phaseRoutingAppliesTo } = await import("./restricted-agents.js");
    expect(phaseRoutingAppliesTo({ adapterConfig: { model: "claude-sonnet-5-5", phaseRouting: "off" } })).toBe(false);
    expect(phaseRoutingAppliesTo({ adapterConfig: { model: "claude-sonnet-5-5", phaseRouting: "on" } })).toBe(true);
    expect(phaseRoutingAppliesTo({ adapterConfig: { model: "claude-sonnet-5-5", phaseRouting: false } })).toBe(true);
  });
});
