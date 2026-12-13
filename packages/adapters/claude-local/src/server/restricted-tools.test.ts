import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildRestrictedClaudeArgs, parseRestrictedTools, prepareRestrictedScratchDir, restrictedMcpServers } from "./restricted-tools.js";

describe("restricted Claude runs", () => {
  it("builds the exact argv: no built-in tools, never prompts, only the allowed Paperclip tools", () => {
    expect(buildRestrictedClaudeArgs({
      allow: ["academy_info", "file_customer_request"],
      resumeSessionId: null,
      model: "claude-sonnet-5-5",
      effort: null,
      maxTurns: 0,
      instructionsFilePath: "/state/bundle/AGENTS.md",
      mcpConfigPath: "/state/runs/r1/mcp/mcp-config.json",
    })).toEqual([
      "--print", "--output-format", "stream-json", "--verbose",
      "--tools", "",
      "--permission-mode", "dontAsk",
      "--allowedTools", "mcp__paperclip-customer__academy_info,mcp__paperclip-customer__file_customer_request",
      "--disable-slash-commands",
      "--settings", "{\"disableAllHooks\":true}",
      "--model", "claude-sonnet-5-5",
      "--append-system-prompt-file", "/state/bundle/AGENTS.md",
      "--mcp-config", "/state/runs/r1/mcp/mcp-config.json", "--strict-mcp-config",
    ]);
  });

  it("never passes the permission bypass, skills, extra arguments or a tool list without its server", () => {
    const resumed = buildRestrictedClaudeArgs({ allow: ["academy_info"], resumeSessionId: "s-1", model: null, effort: "low", maxTurns: 8, instructionsFilePath: "/x", mcpConfigPath: null });
    expect(resumed).toEqual([
      "--print", "--output-format", "stream-json", "--verbose", "--resume", "s-1",
      "--tools", "", "--permission-mode", "dontAsk", "--disable-slash-commands", "--settings", "{\"disableAllHooks\":true}",
      "--effort", "low", "--max-turns", "8",
    ]);
    for (const args of [resumed]) {
      expect(args).not.toContain("--dangerously-skip-permissions");
      expect(args).not.toContain("--add-dir");
      expect(args).not.toContain("--chrome");
    }
  });

  it("keeps only the customer tools server", () => {
    const servers = [
      { name: "Paperclip projects", connectionId: "paperclip-project-tools" },
      { name: "paperclip-customer", connectionId: "paperclip-customer-tools" },
      { name: "GitHub", connectionId: "c1" },
    ];
    expect(restrictedMcpServers(servers)).toEqual([{ name: "paperclip-customer", connectionId: "paperclip-customer-tools" }]);
  });

  it("parses the allow list and refuses malformed config", () => {
    expect(parseRestrictedTools(undefined)).toBeNull();
    expect(parseRestrictedTools({ allow: ["academy_info"] })).toEqual(["academy_info"]);
    expect(() => parseRestrictedTools({ allow: "academy_info" })).toThrow();
    expect(() => parseRestrictedTools({ allow: ["Bash(*)"] })).toThrow();
    expect(() => parseRestrictedTools(["academy_info"])).toThrow();
  });

  it("starts in an empty scratch directory", async () => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), "restricted-"));
    const first = await prepareRestrictedScratchDir(state, "issue-1");
    await fs.writeFile(path.join(first, "left-over.txt"), "x");
    const again = await prepareRestrictedScratchDir(state, "issue-1");
    expect(again).toBe(first);
    expect(await fs.readdir(again)).toEqual([]);
    await expect(prepareRestrictedScratchDir(state, "../escape")).rejects.toThrow();
    await fs.rm(state, { recursive: true, force: true });
  });
});
