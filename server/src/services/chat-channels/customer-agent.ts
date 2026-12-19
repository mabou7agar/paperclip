import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { chatEndpoints } from "@paperclipai/db";
import { memberRouteAgentId, roleRouteAgentIds, supportGroupAgentId } from "./role-routing.js";

/**
 * Customer agent routing (WhatsApp and Telegram). A channel may name a
 * restricted "customer agent" (setup.customerAgentId). Conversations of
 * customers, meaning client groups and unlinked customers' direct chats, are
 * assigned to it; everything else stays with the channel's assigned agent.
 * Both agents are agents the channel's admin chose, so every check that used
 * to accept only the assigned agent accepts either. The same holds for agents
 * an admin named in a role route (role-routing.ts).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type EndpointLike = { provider?: string; assignedAgentId: string; setup?: unknown };

export function endpointCustomerAgentId(endpoint: { provider?: string; setup?: unknown } | null | undefined): string | null {
  if (!endpoint || (endpoint.provider !== undefined && endpoint.provider !== "whatsapp" && endpoint.provider !== "telegram")) return null;
  const value = (endpoint.setup as { customerAgentId?: unknown } | null | undefined)?.customerAgentId;
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/** The channel's assigned agent, its customer agent, or a role route's agent. */
export function endpointServesAgent(endpoint: EndpointLike | null | undefined, agentId: unknown): boolean {
  if (!endpoint || typeof agentId !== "string" || !agentId) return false;
  return endpointServingAgentIds(endpoint).includes(agentId);
}

/** The channel's own agents (assigned and customer), without role-route agents. */
export function endpointOwnAgentIds(endpoint: EndpointLike): string[] {
  const customer = endpointCustomerAgentId(endpoint);
  return customer && customer !== endpoint.assignedAgentId ? [endpoint.assignedAgentId, customer] : [endpoint.assignedAgentId];
}

/**
 * Whose cards (questions, confirmations) a channel delivers: its assigned
 * agent, or an agent a role route names (WhatsApp and Telegram). The customer
 * agent's cards stay out, as before, even when a route also names it.
 */
export function cardAuthorServedByEndpoint(endpoint: EndpointLike, agentId: string | null | undefined): boolean {
  if (!agentId) return false;
  if (agentId === endpoint.assignedAgentId) return true;
  if (agentId === endpointCustomerAgentId(endpoint)) return false;
  return roleRouteAgentIds(endpoint).includes(agentId);
}

/** The agents a channel's conversations may be handled by. */
export function endpointServingAgentIds(endpoint: EndpointLike): string[] {
  const customer = endpointCustomerAgentId(endpoint);
  return [...new Set([endpoint.assignedAgentId, ...(customer ? [customer] : []), ...roleRouteAgentIds(endpoint)])];
}

/**
 * Which agent handles a conversation. A client group with a customer agent is
 * a customer room: its conversation goes to the customer agent, staff
 * messages in it included (one group thread is one conversation; staff use a
 * direct chat with the bot for the full agent). An unlinked customer's direct
 * chat goes to the customer agent too.
 *
 * Role routing (setup.roleRouting, see role-routing.ts): a linked member's
 * direct chat goes to their role's route agent, and the support team group to
 * its support agent. Both come from stored data only (the sender's linked
 * user, the stored role, the group's support marker), never from message text,
 * and never apply to a client group.
 */
export function conversationAgentId(
  endpoint: EndpointLike,
  input: { clientGroup: boolean; customerSender: boolean; isDirectMessage: boolean; supportGroup?: boolean; senderUserId?: string | null },
): string {
  const customer = endpointCustomerAgentId(endpoint);
  if (customer && input.clientGroup) return customer;
  if (customer && input.isDirectMessage && input.customerSender) return customer;
  if (!input.clientGroup) {
    if (input.isDirectMessage && !input.customerSender) {
      const routed = memberRouteAgentId(endpoint, input.senderUserId);
      if (routed) return routed;
    }
    if (!input.isDirectMessage && input.supportGroup) {
      const routed = supportGroupAgentId(endpoint);
      if (routed) return routed;
    }
  }
  return endpoint.assignedAgentId;
}

/** SQL: the joined chat_endpoints row is served by `agentId` (a column or a value). */
export function chatEndpointServesAgentSql(agentId: SQLWrapper | string): SQL<boolean> {
  return sql<boolean>`(${chatEndpoints.assignedAgentId} = ${agentId} or (${chatEndpoints.provider} in ('whatsapp', 'telegram') and (${chatEndpoints.setup} ->> 'customerAgentId' = (${agentId})::text or exists (select 1 from jsonb_each(case when jsonb_typeof(${chatEndpoints.setup} -> 'roleRouting' -> 'routes') = 'object' then ${chatEndpoints.setup} -> 'roleRouting' -> 'routes' else '{}'::jsonb end) as role_route(role, route) where jsonb_typeof(role_route.route) = 'object' and role_route.route ->> 'mode' = 'staff' and role_route.route ->> 'agentId' = (${agentId})::text))))`;
}

/**
 * A customer conversation: its group is a client group, its task is
 * customer-sourced on a channel with a customer agent, or `agentId` is the
 * channel's customer agent. Customers there never see status notices, agent
 * names or admin instructions. A low-trust task on any other channel (an
 * unlinked Slack sender, a GitHub thread) is not a customer conversation.
 */
export async function isCustomerChatConversation(
  db: { execute: (query: SQL) => Promise<unknown> },
  input: { companyId: string; conversationId: string; agentId?: string | null },
): Promise<boolean> {
  const result = await db.execute(sql`
    select (
      exists (
        select 1 from chat_endpoint_resources r
        where r.id = c.resource_id and r.endpoint_id = c.endpoint_id
          and jsonb_typeof(r.metadata -> 'clientGroup') = 'object'
      )
      or exists (
        select 1 from issues i
        where i.id = c.issue_id and i.company_id = c.company_id
          and i.source_trust ->> 'preset' = 'low_trust_review'
          and e.provider in ('whatsapp', 'telegram') and coalesce(e.setup ->> 'customerAgentId', '') <> ''
      )
      or (e.provider in ('whatsapp', 'telegram') and e.setup ->> 'customerAgentId' = ${input.agentId ?? ""})
    ) as customer
    from chat_conversations c
    inner join chat_endpoints e on e.id = c.endpoint_id and e.company_id = c.company_id
    where c.company_id = ${input.companyId} and c.id = ${input.conversationId}
    limit 1
  `);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] })?.rows ?? []) as Array<{ customer?: unknown }>;
  return rows[0]?.customer === true;
}
