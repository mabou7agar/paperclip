/**
 * Restricted agents. An agent whose adapter config carries
 * `restrictedTools: { allow: [...] }` runs with no built-in tools (no shell,
 * files, web or editing), no repository or project workspace, and only the
 * listed Paperclip tools. Only the claude_local adapter enforces this today.
 *
 * A run is "restricted-safe" when its agent is restricted and every allowed
 * tool is one of the customer tools below. Such a run touches nothing but the
 * conversation's own academy facts and filing a request, so a customer-sourced
 * (low-trust) run may start without a sandbox. Everything else keeps the
 * sandbox requirement.
 */
export const RESTRICTED_SAFE_TOOL_NAMES: ReadonlySet<string> = new Set(["academy_info", "file_customer_request"]);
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

/** A customer agent is a restricted-safe agent. */
export const isRestrictedCustomerAgent = isRestrictedSafeAgent;
