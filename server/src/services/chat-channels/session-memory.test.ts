import { describe, expect, it } from "vitest";
import {
  CHAT_SESSION_MEMORY_HEADING,
  CHAT_SESSION_MEMORY_MAX_CHARS,
  chatCustomerRequestOriginId,
  formatChatSessionMemory,
  withChatSessionMemory,
  type ChatSessionMemorySession,
} from "./session-memory.js";
import { clientGroupGuidance, withClientGroupGuidance } from "./client-groups/core.js";
import { chatConversationNeedsAgentRollover, supersededComment } from "./inbound/agent-rollover.js";
import { decodeChatKey, encodeChatKey } from "./chats-view.js";

function session(generation: number, overrides: Partial<ChatSessionMemorySession> = {}): ChatSessionMemorySession {
  return {
    conversationId: `conversation-${generation}`,
    sessionGeneration: generation,
    startedAt: new Date(`2026-11-2${generation}T10:00:00.000Z`),
    issueIdentifier: `OSA-${600 + generation}`,
    issueStatus: "done",
    asked: `Question ${generation}`,
    answered: `Answer ${generation}`,
    ...overrides,
  };
}

describe("chat session memory", () => {
  it("summarises recent sessions with dates, what was asked and answered, and requests", () => {
    const memory = formatChatSessionMemory(
      [session(3), session(2)],
      [
        { conversationId: "conversation-3", identifier: "OSA-700", title: "Feature request: Bulk SMS", status: "backlog" },
        { conversationId: "conversation-2", identifier: "OSA-650", title: "Issue: Login fails", status: "done" },
      ],
    )!;
    expect(memory.startsWith(CHAT_SESSION_MEMORY_HEADING)).toBe(true);
    expect(memory).toContain("2026-11-23 (OSA-603, done): asked \"Question 3\". Replied \"Answer 3\". Filed: OSA-700 Feature request: Bulk SMS (backlog).");
    expect(memory).toContain("2026-11-22 (OSA-602, done)");
    // Only open requests are listed as open.
    expect(memory).toContain("Open requests from this chat: OSA-700 Feature request: Bulk SMS (backlog).");
    expect(memory).not.toMatch(/Open requests[^\n]*OSA-650/);
    expect(memory.indexOf("OSA-603")).toBeLessThan(memory.indexOf("OSA-602"));
  });

  it("has nothing to say for a chat's first session", () => {
    expect(formatChatSessionMemory([], [])).toBeNull();
  });

  it("stays within about 1,500 characters and keeps the newest session", () => {
    const long = "x".repeat(400);
    const memory = formatChatSessionMemory([session(3, { asked: long, answered: long }), session(2, { asked: long, answered: long }), session(1, { asked: long, answered: long })], [])!;
    expect(memory.length).toBeLessThanOrEqual(CHAT_SESSION_MEMORY_MAX_CHARS);
    expect(memory).toContain("OSA-603");
  });

  it("goes before the client-group section, which a client refresh replaces", () => {
    const client = { academyName: "Test Academy", academyId: "42" };
    const guidance = `Base guidance\n\n${clientGroupGuidance(client)}`;
    const memory = `${CHAT_SESSION_MEMORY_HEADING}\nhistory`;
    const combined = withChatSessionMemory(guidance, memory)!;
    expect(combined.indexOf(CHAT_SESSION_MEMORY_HEADING)).toBeLessThan(combined.indexOf("## Client group"));
    // Refreshing the client keeps the history.
    expect(withClientGroupGuidance(combined, { academyName: "Renamed", academyId: "42" })).toContain("history");
    expect(withChatSessionMemory(null, memory)).toBe(memory);
    expect(withChatSessionMemory("Base", null)).toBe("Base");
  });

  it("links filed requests to their chat conversation in the task origin", () => {
    expect(chatCustomerRequestOriginId("abc")).toBe("chat_conversation:abc");
  });
});

describe("agent-change rollover", () => {
  it("rolls over a chat task whose agent differs from the one routing picks now", () => {
    expect(chatConversationNeedsAgentRollover({ assigneeAgentId: "pm", originKind: "chat_channel" }, "customer", "telegram")).toBe(true);
    expect(chatConversationNeedsAgentRollover({ assigneeAgentId: "customer", originKind: "chat_channel" }, "customer", "telegram")).toBe(false);
    expect(chatConversationNeedsAgentRollover({ assigneeAgentId: null, originKind: "chat_channel" }, "customer", "whatsapp")).toBe(true);
  });

  it("never rolls over a task bound from elsewhere, or GitHub review work", () => {
    expect(chatConversationNeedsAgentRollover({ assigneeAgentId: "pm", originKind: "manual" }, "customer", "slack")).toBe(false);
    expect(chatConversationNeedsAgentRollover({ assigneeAgentId: "pm", originKind: "chat_channel" }, "other", "github")).toBe(false);
  });

  it("names the agent that takes over", () => {
    expect(supersededComment("Customer Support")).toBe("Superseded: this chat is now handled by Customer Support. The next message continues in a new conversation.");
  });
});

describe("chat keys", () => {
  it("round-trips the endpoint, conversation and thread", () => {
    const parts = { endpointId: "00000000-0000-4000-8000-000000000001", externalConversationId: "whatsapp:120363@g.us", externalThreadId: "whatsapp:120363@g.us" };
    expect(decodeChatKey(encodeChatKey(parts))).toEqual(parts);
    expect(decodeChatKey("not-a-key")).toBeNull();
  });
});
