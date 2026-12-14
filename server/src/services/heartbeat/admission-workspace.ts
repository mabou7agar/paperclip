import type { ParsedExecutionWorkspaceMode } from "../execution-workspace-policy.js";
import { realpath } from "node:fs/promises";
import type { ExecutionWorkspace } from "@paperclipai/shared";
import type { RealizedExecutionWorkspace } from "../workspace-runtime.js";
import { ConfigurationIncompleteFailure } from "./run-preparation.js";

export function checkoutIssue(input: {
  enabled: boolean; runtime: string | null; adapter: string; driver?: string;
  git?: boolean; external: boolean; fresh: boolean; issueId: string | null;
}) {
  return input.enabled && input.runtime === "legacy" && input.driver === "local" &&
    (input.adapter === "claude_local" || input.adapter === "codex_local") &&
    input.git && !input.external && !input.fresh ? input.issueId : null;
}

export function isolationHold(issueId: string): never {
  throw new ConfigurationIncompleteFailure("The task checkout could not be verified. Restore its binding before running.", {
    configurationIncomplete: { reason: "task_checkout_unverified", issueId },
  });
}

type Binding = Pick<ExecutionWorkspace, "id" | "companyId" | "sourceIssueId" | "mode" | "cwd" | "strategyType" | "branchName">;

export function applyCheckoutPolicy(issueId: string, companyId: string, previousId: string | null,
  saved: Binding | null, mode: ParsedExecutionWorkspaceMode, config: Record<string, unknown>, hasSession = false)
  : { mode: ParsedExecutionWorkspaceMode; config: Record<string, unknown> } {
  if (!previousId && hasSession) isolationHold(issueId);
  if (previousId && (!saved || saved.id !== previousId || saved.sourceIssueId !== issueId ||
    saved.companyId !== companyId || !saved.cwd)) isolationHold(issueId);
  if (saved?.mode === "shared_workspace" && previousId) {
    if (mode !== "shared_workspace" || saved.strategyType !== "project_primary") isolationHold(issueId);
    return { mode, config };
  }
  if (mode !== "shared_workspace" && mode !== "isolated_workspace") isolationHold(issueId);
  const strategy = config.workspaceStrategy as Record<string, unknown> | undefined;
  if (strategy?.type && strategy.type !== "git_worktree") isolationHold(issueId);
  if (previousId && saved) {
    if (saved.strategyType !== "git_worktree" || saved.mode !== "isolated_workspace" ||
        !saved.branchName || (strategy?.existingBranch && strategy.existingBranch !== saved.branchName)) isolationHold(issueId);
    const branch = saved.branchName === "task-" + issueId ? "task-{{issue.id}}" : saved.branchName;
    return { mode: "isolated_workspace", config: { ...config, workspaceStrategy: {
      ...strategy, type: "git_worktree", ...(strategy?.existingBranch ? {} : { branchTemplate: branch }),
    } } };
  }
  if (strategy?.existingBranch) isolationHold(issueId);
  return { mode: "isolated_workspace", config: { ...config,
    workspaceStrategy: { ...strategy, type: "git_worktree", branchTemplate: "task-{{issue.id}}" } } };
}

// A previously bound shared session must keep its exact path. Admission
// serializes that path. Never silently reset it onto a new worktree.
export async function verifyTaskCheckout(
  issueId: string, companyId: string, previousId: string | null,
  saved: Binding | null,
  actual: Pick<RealizedExecutionWorkspace, "cwd" | "baseCwd" | "worktreePath" | "strategy" | "branchName">,
) {
  if (!saved || saved.companyId !== companyId || saved.sourceIssueId !== issueId ||
    (previousId && saved.id !== previousId) || !saved.cwd || saved.strategyType !== actual.strategy) isolationHold(issueId);
  const cwd = await realpath(actual.cwd);
  if (await realpath(saved.cwd) !== cwd) isolationHold(issueId);
  if (previousId && saved.mode === "shared_workspace" && actual.strategy === "project_primary") {
    // Legacy admission compares stored paths in SQL. Require one canonical
    // spelling there so that a second alias cannot bypass the lock.
    if (saved.cwd !== cwd) isolationHold(issueId);
    return;
  }
  if (actual.branchName !== saved.branchName || saved.mode !== "isolated_workspace" || actual.strategy !== "git_worktree" ||
      !actual.worktreePath || await realpath(actual.worktreePath) !== cwd || await realpath(actual.baseCwd) === cwd) isolationHold(issueId);
}
