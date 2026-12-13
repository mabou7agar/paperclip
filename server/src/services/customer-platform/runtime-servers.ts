import type { Db } from "@paperclipai/db";
import { isRestrictedCustomerAgent, restrictedToolAllowList } from "../restricted-agents.js";
import { readyStaffDatabases } from "./connections.js";

/** Names Claude sees (mcp__<name>__<tool>); the claude_local adapter keeps only the customer server for restricted runs. */
export const CUSTOMER_TOOLS_SERVER = { name: "paperclip-customer", connectionId: "paperclip-customer-tools", path: "/api/mcp/customer-tools" } as const;
export const DATABASE_TOOLS_SERVER = { name: "paperclip-database", connectionId: "paperclip-database-tools", path: "/api/mcp/database-tools" } as const;

/**
 * MCP servers for the support and database tools, authenticated with the
 * run's own token. A restricted agent gets only the customer server (and the
 * caller drops every other server); other agents get the database server only
 * when an admin allowed them on at least one of the company's ready databases.
 */
export async function paperclipSupportMcpServers(
  db: Db,
  input: { agent: { id: string; companyId: string; adapterType: string; adapterConfig: unknown }; authToken: string; apiBaseUrl: string },
): Promise<{ restricted: boolean; servers: Array<{ name: string; url: string; token: string; connectionId: string }> }> {
  const agent = { adapterType: input.agent.adapterType, adapterConfig: (input.agent.adapterConfig ?? {}) as Record<string, unknown> };
  const base = input.apiBaseUrl.replace(/\/+$/, "");
  if (isRestrictedCustomerAgent(agent)) {
    const allow = restrictedToolAllowList(agent.adapterConfig) ?? [];
    return {
      restricted: true,
      servers: allow.length > 0
        ? [{ name: CUSTOMER_TOOLS_SERVER.name, url: `${base}${CUSTOMER_TOOLS_SERVER.path}`, token: input.authToken, connectionId: CUSTOMER_TOOLS_SERVER.connectionId }]
        : [],
    };
  }
  // A restricted list with other tools is not restricted-safe; it gets no extra servers.
  if (restrictedToolAllowList(agent.adapterConfig)) return { restricted: true, servers: [] };
  if ((await readyStaffDatabases(db, input.agent.companyId, input.agent.id)).length > 0)
    return { restricted: false, servers: [{ name: DATABASE_TOOLS_SERVER.name, url: `${base}${DATABASE_TOOLS_SERVER.path}`, token: input.authToken, connectionId: DATABASE_TOOLS_SERVER.connectionId }] };
  return { restricted: false, servers: [] };
}
