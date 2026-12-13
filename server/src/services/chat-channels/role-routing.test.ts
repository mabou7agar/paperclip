import { describe, expect, it } from "vitest";
import { cardAuthorServedByEndpoint, conversationAgentId, endpointOwnAgentIds, endpointServesAgent, endpointServingAgentIds } from "./customer-agent.js";
import { chatConversationMode, chatRoleOf, databaseAdminAgentId, memberRouteAgentId, roleRoutingOf, supportGroupAgentId } from "./role-routing.js";

const PM = "33333333-3333-4333-8333-333333333333";
const SUPPORT_AGENT = "44444444-4444-4444-8444-444444444444";
const DBA = "55555555-5555-4555-8555-555555555555";
const STRANGER = "66666666-6666-4666-8666-666666666666";

const roleRouting = {
  memberRoles: { "team-sara": "support", "team-omar": "backend", "owner-user": "owner" },
  routes: { support: { agentId: SUPPORT_AGENT, mode: "staff" } },
  databaseAdminAgentId: DBA,
};
const endpoint = { provider: "whatsapp", assignedAgentId: PM, setup: { customerAgentId: SUPPORT_AGENT, roleRouting } };

describe("role routing: which agent a conversation goes to", () => {
  it("sends a linked support member's direct chat to Customer Support", () => {
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: false, isDirectMessage: true, senderUserId: "team-sara" })).toBe(SUPPORT_AGENT);
  });

  it("keeps the channel's agent for members whose role has no route, and for unknown members", () => {
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: false, isDirectMessage: true, senderUserId: "team-omar" })).toBe(PM);
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: false, isDirectMessage: true, senderUserId: "team-new" })).toBe(PM);
  });

  it("keeps the owner on the channel's agent unless a route exists for owner", () => {
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: false, isDirectMessage: true, senderUserId: "owner-user" })).toBe(PM);
    const withOwnerRoute = { ...endpoint, setup: { ...endpoint.setup, roleRouting: { ...roleRouting, routes: { ...roleRouting.routes, owner: { agentId: SUPPORT_AGENT, mode: "staff" } } } } };
    expect(conversationAgentId(withOwnerRoute, { clientGroup: false, customerSender: false, isDirectMessage: true, senderUserId: "owner-user" })).toBe(SUPPORT_AGENT);
  });

  it("leaves unlinked senders exactly as before (the customer agent for a direct chat)", () => {
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: true, isDirectMessage: true, senderUserId: null })).toBe(SUPPORT_AGENT);
    const noCustomerAgent = { ...endpoint, setup: { roleRouting } };
    expect(conversationAgentId(noCustomerAgent, { clientGroup: false, customerSender: true, isDirectMessage: true, senderUserId: null })).toBe(PM);
  });

  it("never lets role routing touch a client group: it stays with the customer agent (or the channel's agent without one)", () => {
    expect(conversationAgentId(endpoint, { clientGroup: true, customerSender: false, isDirectMessage: false, supportGroup: true, senderUserId: "team-omar" })).toBe(SUPPORT_AGENT);
    expect(conversationAgentId(endpoint, { clientGroup: true, customerSender: true, isDirectMessage: false, senderUserId: null })).toBe(SUPPORT_AGENT);
    const toPm = { ...endpoint, setup: { roleRouting: { ...roleRouting, routes: { backend: { agentId: PM, mode: "staff" } } } } };
    expect(conversationAgentId(toPm, { clientGroup: true, customerSender: false, isDirectMessage: false, senderUserId: "team-omar" })).toBe(PM);
  });

  it("sends the support team group to its support agent for everyone, defaulting to the customer agent", () => {
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: false, isDirectMessage: false, supportGroup: true, senderUserId: "team-omar" })).toBe(SUPPORT_AGENT);
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: false, isDirectMessage: false, supportGroup: true, senderUserId: "owner-user" })).toBe(SUPPORT_AGENT);
    expect(supportGroupAgentId({ ...endpoint, setup: { ...endpoint.setup, roleRouting: { ...roleRouting, supportGroupAgentId: PM } } })).toBe(PM);
    // An ordinary (non-support) group keeps the channel's agent.
    expect(conversationAgentId(endpoint, { clientGroup: false, customerSender: false, isDirectMessage: false, supportGroup: false, senderUserId: "team-sara" })).toBe(PM);
  });

  it("changes nothing for a channel without role routing", () => {
    const plain = { provider: "whatsapp", assignedAgentId: PM, setup: { customerAgentId: SUPPORT_AGENT } };
    expect(conversationAgentId(plain, { clientGroup: false, customerSender: false, isDirectMessage: false, supportGroup: true, senderUserId: "team-sara" })).toBe(PM);
    expect(conversationAgentId(plain, { clientGroup: false, customerSender: false, isDirectMessage: true, senderUserId: "team-sara" })).toBe(PM);
    expect(supportGroupAgentId(plain)).toBeNull();
  });

  it("routes a role to a team agent the admin chose, and the channel then serves that agent", () => {
    const marketing = { ...endpoint, setup: { ...endpoint.setup, roleRouting: { ...roleRouting, memberRoles: { ...roleRouting.memberRoles, "team-lina": "marketing" }, routes: { ...roleRouting.routes, marketing: { agentId: STRANGER, mode: "staff" } } } } };
    expect(memberRouteAgentId(marketing, "team-lina")).toBe(STRANGER);
    expect(conversationAgentId(marketing, { clientGroup: false, customerSender: false, isDirectMessage: true, senderUserId: "team-lina" })).toBe(STRANGER);
    expect(conversationAgentId(marketing, { clientGroup: true, customerSender: false, isDirectMessage: false, senderUserId: "team-lina" })).toBe(SUPPORT_AGENT);
    expect(endpointServesAgent(marketing, STRANGER)).toBe(true);
    expect(endpointServingAgentIds(marketing)).toEqual([PM, SUPPORT_AGENT, STRANGER]);
    expect(endpointServesAgent(endpoint, STRANGER)).toBe(false);
    expect(endpointServesAgent({ ...marketing, provider: "slack" }, STRANGER)).toBe(false);
    expect(endpointOwnAgentIds(marketing)).toEqual([PM, SUPPORT_AGENT]);
    // Cards: the assigned agent and routed team agents, never the customer agent.
    expect(cardAuthorServedByEndpoint(marketing, STRANGER)).toBe(true);
    expect(cardAuthorServedByEndpoint(marketing, PM)).toBe(true);
    expect(cardAuthorServedByEndpoint(marketing, SUPPORT_AGENT)).toBe(false);
    expect(cardAuthorServedByEndpoint(endpoint, STRANGER)).toBe(false);
    expect(cardAuthorServedByEndpoint({ ...marketing, provider: "slack" }, STRANGER)).toBe(false);
    expect(cardAuthorServedByEndpoint(marketing, null)).toBe(false);
    // A routed team agent never gets staff mode (staff tools stay with the channel's own agents).
    expect(chatConversationMode({ endpoint: marketing, agentId: STRANGER, isDirectMessage: true, clientGroup: false, supportGroup: false, lowTrust: false, startedByUserId: "team-lina" })).toBe("default");
  });

  it("keeps the support group on the channel's own agents, and ignores other providers and malformed entries", () => {
    const stray = { ...endpoint, setup: { ...endpoint.setup, roleRouting: { ...roleRouting, supportGroupAgentId: STRANGER } } };
    expect(supportGroupAgentId(stray)).toBeNull();
    expect(memberRouteAgentId({ ...endpoint, provider: "slack" }, "team-sara")).toBeNull();
    expect(chatRoleOf({ ...endpoint, provider: "slack" }, "team-sara")).toBeNull();
    const parsed = roleRoutingOf({ roleRouting: {
      memberRoles: { "team-a": "Support", "team-b": "support", "bad id!": "support" },
      routes: { support: { agentId: SUPPORT_AGENT, mode: "staff" }, backend: { agentId: "not-a-uuid", mode: "staff" }, pm: { agentId: PM, mode: "customer" } },
      databaseAdminAgentId: "nope",
    } });
    expect(parsed).toEqual({ memberRoles: { "team-b": "support" }, routes: { support: { agentId: SUPPORT_AGENT, mode: "staff" } }, supportGroupAgentId: null, databaseAdminAgentId: null });
    expect(roleRoutingOf({})).toBeNull();
    expect(databaseAdminAgentId(endpoint)).toBe(DBA);
  });
});

describe("role routing: staff mode", () => {
  const base = { endpoint, agentId: SUPPORT_AGENT, isDirectMessage: true, clientGroup: false, supportGroup: false, lowTrust: false, startedByUserId: "team-sara" };

  it("is staff mode for a routed member's direct chat with the routed agent", () => {
    expect(chatConversationMode(base)).toBe("staff");
  });

  it("is staff mode in the support team group, for the support agent only", () => {
    expect(chatConversationMode({ ...base, isDirectMessage: false, supportGroup: true, startedByUserId: "team-omar" })).toBe("staff");
    expect(chatConversationMode({ ...base, isDirectMessage: false, supportGroup: true, agentId: PM })).toBe("default");
  });

  it("is never staff mode in a client group, in a task an unlinked person wrote to, or for an unrouted member", () => {
    expect(chatConversationMode({ ...base, isDirectMessage: false, clientGroup: true, supportGroup: true })).toBe("default");
    expect(chatConversationMode({ ...base, lowTrust: true })).toBe("default");
    expect(chatConversationMode({ ...base, isDirectMessage: false, supportGroup: true, lowTrust: true })).toBe("default");
    expect(chatConversationMode({ ...base, startedByUserId: "team-omar" })).toBe("default");
    expect(chatConversationMode({ ...base, startedByUserId: null })).toBe("default");
    expect(chatConversationMode({ ...base, agentId: PM })).toBe("default");
    expect(chatConversationMode({ ...base, endpoint: { ...endpoint, provider: "slack" } })).toBe("default");
  });
});
