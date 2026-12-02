import { type, label, DEFAULT_AGY_MODEL } from "./constants.js";
import { execute, testEnvironment, sessionCodec } from "./server.js";

export { type, label, DEFAULT_AGY_MODEL };

// From `agy models` on the owner's account (2026-11-06). Any id that
// `agy models` lists can be typed in the model field.
export const models = [
  { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
  { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
  { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6 (Thinking) via Antigravity" },
  { id: "claude-opus-4-6-thinking", label: "Claude Opus 4.6 (Thinking) via Antigravity" },
  { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium) via Antigravity" },
];

export const agentConfigurationDoc = `# agy_local agent configuration

Adapter: agy_local

Runs Google's Antigravity CLI (\`agy -p\`) on the Paperclip host, signed in with
the host's Google account. Usage comes from that account's weekly Antigravity
quota, not from a metered API key.

Use when:
- You want a Gemini (or Antigravity-hosted Claude/GPT) agent without an API key
- Review-type work: UX/UI review, second-opinion review, research

Don't use when:
- Heavy all-day implementation work (the weekly quota is limited)
- The run must execute on a remote or sandbox target (local only)

Core fields:
- model (string, optional): an id from \`agy models\`. Default ${DEFAULT_AGY_MODEL}.
- effort (string, optional): low | medium | high | xhigh | max
- mode (string, optional): agy execution mode (accept-edits | auto | plan)
- skipPermissions (boolean, optional, default false): pass
  --dangerously-skip-permissions. Without it agy may refuse tool steps that
  need approval in unattended runs. The board operator decides this.
- cwd (string, optional): fallback working directory
- instructionsFilePath (string, optional): agent instructions; included in the
  prompt of every fresh conversation
- promptTemplate (string, optional)
- command (string, optional): defaults to $HOME/.local/bin/agy, else agy
- extraArgs (string[], optional)
- env (object, optional)
- timeoutSec (number, optional), graceSec (number, optional, default 20)

Notes:
- Conversations resume across heartbeats with \`--conversation <id>\`. An unknown
  id makes agy start a fresh conversation, so a lost session never blocks a task.
- agy also reads AGENTS.md from the working folder by itself.
- Quota exhaustion is reported as errorFamily provider_quota.
- Sign-in: run \`agy\` once interactively on the host (Google OAuth).
`;

// Registration fields live here because Paperclip's hot reload re-imports only
// the package entry. Changes to server.js need a Paperclip restart.
export function createServerAdapter() {
  return {
    type,
    label,
    execute,
    testEnvironment,
    sessionCodec,
    models,
    agentConfigurationDoc,
    // Runs receive a Paperclip API token (PAPERCLIP_API_KEY) and the agent's
    // instructions bundle path, like the built-in local adapters.
    supportsLocalAgentJwt: true,
    supportsInstructionsBundle: true,
    instructionsPathKey: "instructionsFilePath",
    requiresMaterializedRuntimeSkills: false,
  };
}
