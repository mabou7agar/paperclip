import { expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realizeExecutionWorkspace } from "../workspace-runtime.js";
import { applyCheckoutPolicy, checkoutIssue, verifyTaskCheckout } from "./admission-workspace.js";

it("prepares distinct Git worktrees and refuses a foreign binding or fallback", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "admission-")));
  const baseCwd = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  try {
    git("init", "-q", "-b", "main", baseCwd);
    git("-C", baseCwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
    const tasks = await Promise.all(["A","B"].map(async id => {
      const original = { workspaceStrategy: { type: "git_worktree", worktreeParentDir: join(root, "isolated") } };
      const policy = applyCheckoutPolicy(id, "co", null, null, "shared_workspace", original);
      expect(policy.mode).toBe("isolated_workspace");
      expect(original.workspaceStrategy).not.toHaveProperty("branchTemplate");
      const actual = await realizeExecutionWorkspace({
        base: { baseCwd, source: "project_primary", projectId: null, workspaceId: null, repoUrl: null, repoRef: "main" },
        agent: { id: "agent", name: "test", companyId: "co" },
        issue: { id, identifier: "TEST-" + id, title: "Same" },
        config: policy.config,
      });
      expect(actual.branchName).toBe("task-" + id);
      const saved = { id, branchName: actual.branchName, sourceIssueId: id, companyId: "co", cwd: actual.cwd, strategyType: "git_worktree", mode: "isolated_workspace" } as const;
      await verifyTaskCheckout(id, "co", null, saved, actual);
      expect(applyCheckoutPolicy(id, "co", id, saved, "shared_workspace", {})).toMatchObject({mode: "isolated_workspace"});
      await verifyTaskCheckout(id, "co", id, saved, actual);
      await writeFile(join(actual.cwd, "edit"), id);
      return { id, actual, saved };
    }));
    for (const {id, actual, saved} of tasks) {
      expect(await readFile(join(actual.cwd, "edit"), "utf8")).toBe(id);
      await expect(verifyTaskCheckout("other", "co", null, saved, actual)).rejects.toThrow();
      await expect(verifyTaskCheckout(id, "co", null, saved, { ...actual, cwd: baseCwd })).rejects.toThrow();
    }
    await expect(readFile(join(baseCwd, "edit"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("protects legacy local Git runs only and never remaps an unbound session", () => {
  const local = { enabled: true, runtime: "legacy", driver: "local", adapter: "claude_local",
    git: true, external: false, fresh: false, issueId: "task" };
  expect(checkoutIssue(local)).toBe("task");
  for (const change of [{ driver: "ssh" }, { external: true }, { runtime: "native" },
    { enabled: false }, { fresh: true }, { git: false }, { adapter: "process" }]) {
    expect(checkoutIssue({ ...local, ...change })).toBeNull();
  }
  expect(() => applyCheckoutPolicy("task", "co", null, null, "shared_workspace", {}, true)).toThrow();
  for (const mode of ["agent_default", "operator_branch"] as const) {
    expect(() => applyCheckoutPolicy("task", "co", null, null, mode, {})).toThrow();
  }
  const saved = { id: "old", companyId: "co", sourceIssueId: "task", strategyType: "git_worktree",
    mode: "isolated_workspace", branchName: "custom/retained", cwd: "/saved" } as const;
  expect(applyCheckoutPolicy("task", "co", "old", saved, "shared_workspace", {}, true))
    .toMatchObject({ mode: "isolated_workspace", config: { workspaceStrategy: { branchTemplate: saved.branchName } } });
});
