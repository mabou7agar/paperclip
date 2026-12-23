/**
 * Environment every Claude run starts with unless the agent's own config env
 * sets the same key.
 *
 * - CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: a run ends when its turn ends, so a
 *   command or monitor left in the background is killed with it (a ship script
 *   that merged nothing). Keep long work in the foreground of the same run.
 * - BASH_MAX_TIMEOUT_MS: lets one foreground command run up to an hour; the
 *   stalled-tool bound already stays 15 minutes above it.
 */
export const CLAUDE_RUN_ENV_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  BASH_MAX_TIMEOUT_MS: "3600000",
});
