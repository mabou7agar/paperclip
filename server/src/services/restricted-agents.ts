/**
 * Restricted agents. An agent whose adapter config carries
 * `restrictedTools: { allow: [...] }` runs with no built-in tools (no shell,
 * files, web or editing), no repository or project workspace, and only the
 * listed Paperclip tools. Only the claude_local adapter enforces this today.
 *
 * A run is "restricted-safe" when its agent is restricted and every allowed
 * tool is one of the customer tools below. Such a run touches nothing but the
 * conversation's own account: its facts, filing a request, and account_action,
 * whose changes are limited to the company's allow-list of settings, only for
 * the account's verified owner after the owner's own confirmation, and applied
 * by the platform API (which checks the owner again). The old names
 * academy_info and academy_action are kept as aliases. So a customer-sourced
 * (low-trust) run may start without a sandbox. Everything else keeps the
 * sandbox requirement.
 */
export const RESTRICTED_SAFE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "account_info", "file_customer_request", "account_action",
  // Read only: the account's plan options (plan upgrades are filed with file_customer_request).
  "plan_options",
  // Read only: email delivery for one address (by fingerprint).
  "mail_status",
  // Staff mode only (role-routed team chats); never offered in customer mode.
  "ask_database_admin", "find_account", "customer_db_query", "customer_db_schema",
  // Old names, accepted until every customer agent's allow list uses the new ones.
  "academy_info", "academy_action",
]);
export const RESTRICTED_TOOL_ADAPTERS: ReadonlySet<string> = new Set(["claude_local"]);
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** The allow list, or null when the config does not restrict tools (or is malformed: fail closed to "not restricted"). */
export function restrictedToolAllowList(adapterConfig: Record<string, unknown> | null | undefined): string[] | null {
  const raw = adapterConfig?.restrictedTools;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const allow = (raw as { allow?: unknown }).allow;
  if (!Array.isArray(allow) || allow.length > 32 || !allow.every((name) => typeof name === "string" && TOOL_NAME.test(name))) return null;
  return [...new Set(allow as string[])];
}

/** Restricted and limited to the customer tools: safe to run for a customer without a sandbox. */
export function isRestrictedSafeAgent(agent: { adapterType: string; adapterConfig: Record<string, unknown> | null | undefined } | null | undefined): boolean {
  if (!agent || !RESTRICTED_TOOL_ADAPTERS.has(agent.adapterType)) return false;
  const allow = restrictedToolAllowList(agent.adapterConfig);
  return allow !== null && allow.every((name) => RESTRICTED_SAFE_TOOL_NAMES.has(name));
}

/**
 * Phase routing rebuilds an agent's adapter config from a routing profile and
 * keeps only a fixed list of keys, which drops `restrictedTools`. A restricted
 * agent therefore never takes a phase route: it always runs with its own
 * adapter, model and tool limits.
 *
 * An agent can also opt out with `adapterConfig.phaseRouting: "off"`, for
 * example one that runs on a remote environment signed in to its own harness:
 * a routed profile would swap in another harness the remote does not have.
 */
export function phaseRoutingAppliesTo(agent: { adapterConfig: Record<string, unknown> | null | undefined } | null | undefined): boolean {
  if (agent?.adapterConfig?.phaseRouting === "off") return false;
  return restrictedToolAllowList(agent?.adapterConfig) === null && !(agent?.adapterConfig && "restrictedTools" in agent.adapterConfig);
}

/** A customer agent is a restricted-safe agent. */
export const isRestrictedCustomerAgent = isRestrictedSafeAgent;
