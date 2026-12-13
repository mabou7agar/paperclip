import fs from "node:fs/promises";
import path from "node:path";

/**
 * Restricted runs (`restrictedTools: { allow: [...] }` in the adapter config).
 *
 * Claude Code 2.1.x flags used (checked against `claude --help` of 2.1.319):
 *   --tools ""                  disables every built-in tool (no Bash, file, edit, web or agent tools)
 *   --permission-mode dontAsk   never prompts; anything not pre-approved is denied
 *   --allowedTools <names>      pre-approves only the listed Paperclip MCP tools
 *   --mcp-config <file> --strict-mcp-config   only the Paperclip server(s) holding those tools
 *   --disable-slash-commands    no skills or commands
 *   --settings {"disableAllHooks":true}       no settings hooks can run commands
 * --dangerously-skip-permissions, --add-dir (skills), --chrome and extraArgs
 * are never passed, and the run starts in an empty scratch directory.
 */
export const RESTRICTED_MCP_SERVER_NAME = "paperclip-customer";
export const RESTRICTED_MCP_CONNECTION_ID = "paperclip-customer-tools";
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** The allow list, or null when tools are not restricted. A malformed value is refused (fail closed). */
export function parseRestrictedTools(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("restrictedTools must be an object with an allow list");
  const allow = (value as { allow?: unknown }).allow;
  if (!Array.isArray(allow) || allow.length > 32 || !allow.every((name) => typeof name === "string" && TOOL_NAME.test(name)))
    throw new Error("restrictedTools.allow must be a list of tool names");
  return [...new Set(allow as string[])];
}

/** Claude's name for a tool on an MCP server. */
export function restrictedMcpToolName(tool: string, serverName = RESTRICTED_MCP_SERVER_NAME): string {
  return `mcp__${serverName}__${tool}`;
}

/** Keep only the Paperclip server that serves the allowed tools. */
export function restrictedMcpServers<T extends { connectionId: string }>(servers: readonly T[]): T[] {
  return servers.filter((server) => server.connectionId === RESTRICTED_MCP_CONNECTION_ID);
}

export interface RestrictedClaudeArgsInput {
  allow: readonly string[];
  resumeSessionId: string | null;
  model: string | null;
  effort: string | null;
  maxTurns: number;
  instructionsFilePath: string | undefined;
  mcpConfigPath: string | null;
}

/** The exact argv for a restricted run. */
export function buildRestrictedClaudeArgs(input: RestrictedClaudeArgsInput): string[] {
  const args = ["--print", "--output-format", "stream-json", "--verbose"];
  if (input.resumeSessionId) args.push("--resume", input.resumeSessionId);
  args.push("--tools", "");
  args.push("--permission-mode", "dontAsk");
  if (input.allow.length > 0 && input.mcpConfigPath) {
    args.push("--allowedTools", input.allow.map((tool) => restrictedMcpToolName(tool)).join(","));
  }
  args.push("--disable-slash-commands");
  args.push("--settings", JSON.stringify({ disableAllHooks: true }));
  if (input.model) args.push("--model", input.model);
  if (input.effort) args.push("--effort", input.effort);
  if (input.maxTurns > 0) args.push("--max-turns", String(input.maxTurns));
  if (input.instructionsFilePath && !input.resumeSessionId) args.push("--append-system-prompt-file", input.instructionsFilePath);
  if (input.mcpConfigPath) args.push("--mcp-config", input.mcpConfigPath, "--strict-mcp-config");
  return args;
}

/**
 * An empty working directory for a restricted run (no repository, no project
 * files). Keyed by task so Claude can resume the task's session (sessions live
 * in the Claude config folder, not here); emptied before every run.
 */
export async function prepareRestrictedScratchDir(stateDir: string, key: string): Promise<string> {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(key)) throw new Error("Invalid key for a restricted scratch directory");
  const dir = path.join(stateDir, "restricted-scratch", key);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}
