// Kept free of database imports: heartbeat task context and the tools route use it.
/**
 * Role routing (WhatsApp and Telegram), stored in the channel's setup as
 * `setup.roleRouting` (no table, no migration):
 *
 *   {
 *     memberRoles: { [paperclipUserId]: role },
 *     routes: { [role]: { agentId, mode: "staff" } },
 *     supportGroupAgentId?: agentId,   // default: the channel's customer agent
 *     databaseAdminAgentId?: agentId,  // receives ask_database_admin tasks
 *   }
 *
 * Everything here is decided from stored data only: the linked identity of the
 * sender (a Paperclip user id), the role an admin stored for that user, the
 * support-group marker on the group's resource, and whether the task ever took
 * a message from an unlinked person (low trust). Message text never decides.
 *
 * A route names the channel's assigned agent, its customer agent, or a team
 * agent of the same company that an owner or admin chose for that role (for
 * example marketing staff to a Creative Director); writes are checked in
 * endpoints.ts. A routed agent counts as served by the channel, so every
 * delivery, wake and publication check accepts it (customer-agent.ts). The
 * support group may still only use the channel's own agents.
 */
export const CHAT_ROLE = /^[a-z][a-z0-9_-]{0,31}$/;
export const CHAT_ROLE_MEMBER_MAX = 500;
export const CHAT_ROLE_ROUTE_MAX = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface ChatRoleRoute {
  agentId: string;
  mode: "staff";
}

export interface ChatRoleRouting {
  memberRoles: Record<string, string>;
  routes: Record<string, ChatRoleRoute>;
  supportGroupAgentId: string | null;
  databaseAdminAgentId: string | null;
}

type EndpointLike = { provider?: string; assignedAgentId: string; setup?: unknown };

function roleRoutingProvider(provider: string | undefined): boolean {
  return provider === undefined || provider === "whatsapp" || provider === "telegram";
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function uuidOrNull(value: unknown): string | null {
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/** The stored role routing, malformed entries dropped; null when the channel has none. */
export function roleRoutingOf(setup: unknown): ChatRoleRouting | null {
  const raw = record(record(setup)?.roleRouting);
  if (!raw) return null;
  const memberRoles: Record<string, string> = {};
  for (const [userId, role] of Object.entries(record(raw.memberRoles) ?? {}).slice(0, CHAT_ROLE_MEMBER_MAX)) {
    if (USER_ID.test(userId) && typeof role === "string" && CHAT_ROLE.test(role)) memberRoles[userId] = role;
  }
  const routes: Record<string, ChatRoleRoute> = {};
  for (const [role, route] of Object.entries(record(raw.routes) ?? {}).slice(0, CHAT_ROLE_ROUTE_MAX)) {
    const value = record(route);
    const agentId = uuidOrNull(value?.agentId);
    if (CHAT_ROLE.test(role) && agentId && value?.mode === "staff") routes[role] = { agentId, mode: "staff" };
  }
  return {
    memberRoles,
    routes,
    supportGroupAgentId: uuidOrNull(raw.supportGroupAgentId),
    databaseAdminAgentId: uuidOrNull(raw.databaseAdminAgentId),
  };
}

function customerAgentOf(setup: unknown): string | null {
  return uuidOrNull(record(setup)?.customerAgentId);
}

/** The channel's own agents: its assigned agent or its customer agent. */
function ownAgentOfChannel(endpoint: EndpointLike, agentId: string | null): agentId is string {
  return Boolean(agentId) && (agentId === endpoint.assignedAgentId || agentId === customerAgentOf(endpoint.setup));
}

/** The agents a role route names on this channel (WhatsApp and Telegram only). */
export function roleRouteAgentIds(endpoint: { provider?: string; setup?: unknown }): string[] {
  if (!roleRoutingProvider(endpoint.provider)) return [];
  return [...new Set(Object.values(roleRoutingOf(endpoint.setup)?.routes ?? {}).map((route) => route.agentId))];
}

/** The chat role an admin stored for a Paperclip user on this channel, or null. */
export function chatRoleOf(endpoint: { provider?: string; setup?: unknown }, userId: string | null | undefined): string | null {
  if (!userId || !roleRoutingProvider(endpoint.provider)) return null;
  return roleRoutingOf(endpoint.setup)?.memberRoles[userId] ?? null;
}

/** The staff route agent for a linked user's direct chat, or null (then the chat behaves as before). */
export function memberRouteAgentId(endpoint: EndpointLike, userId: string | null | undefined): string | null {
  const role = chatRoleOf(endpoint, userId);
  if (!role) return null;
  return roleRoutingOf(endpoint.setup)?.routes[role]?.agentId ?? null;
}

/**
 * The support team group's agent: roleRouting.supportGroupAgentId, else the
 * channel's customer agent. Only when the channel has role routing at all;
 * without it the support group keeps the channel's assigned agent as before.
 */
export function supportGroupAgentId(endpoint: EndpointLike): string | null {
  if (!roleRoutingProvider(endpoint.provider)) return null;
  const routing = roleRoutingOf(endpoint.setup);
  if (!routing) return null;
  const agentId = routing.supportGroupAgentId ?? customerAgentOf(endpoint.setup);
  return ownAgentOfChannel(endpoint, agentId) ? agentId : null;
}

/** The agent ask_database_admin tasks go to, or null when not set. */
export function databaseAdminAgentId(endpoint: { provider?: string; setup?: unknown }): string | null {
  if (!roleRoutingProvider(endpoint.provider)) return null;
  return roleRoutingOf(endpoint.setup)?.databaseAdminAgentId ?? null;
}

export interface ChatModeInput {
  endpoint: EndpointLike;
  /** The agent running the conversation's task. */
  agentId: string;
  isDirectMessage: boolean;
  /** The conversation's group is a client group (customer room). */
  clientGroup: boolean;
  /** The conversation's group carries the support-group marker. */
  supportGroup: boolean;
  /** The task ever took a message from an unlinked person (low-trust containment). */
  lowTrust: boolean;
  /**
   * The Paperclip user who started the task. A task that is not low trust
   * only ever took messages from linked people, so for a direct chat this is
   * the linked member on the other side.
   */
  startedByUserId: string | null;
}

/**
 * Staff mode: the conversation is a linked team member's direct chat routed by
 * their role, or the support team group, and the agent is the routed one.
 * Never in a client group and never in a task an unlinked person wrote to;
 * customer mode there stays exactly as it was.
 */
export function chatConversationMode(input: ChatModeInput): "staff" | "default" {
  if (!roleRoutingProvider(input.endpoint.provider)) return "default";
  if (input.clientGroup || input.lowTrust) return "default";
  if (input.isDirectMessage) {
    // Staff mode unlocks staff tools (read-only customer data), so only the
    // channel's own agents get it; a routed team agent runs in default mode.
    const routed = memberRouteAgentId(input.endpoint, input.startedByUserId);
    return routed && routed === input.agentId && ownAgentOfChannel(input.endpoint, routed) ? "staff" : "default";
  }
  if (input.supportGroup) {
    const routed = supportGroupAgentId(input.endpoint);
    return routed && routed === input.agentId ? "staff" : "default";
  }
  return "default";
}
