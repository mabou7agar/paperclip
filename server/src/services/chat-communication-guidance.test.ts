import { describe, expect, it } from "vitest";
import { CHAT_PROVIDERS, updateChatEndpointSchema } from "@paperclipai/shared";
import { buildChatCommunicationGuidance, supportsChatCommunicationInstructions } from "./chat-communication-guidance.js";

describe("initial medium communication guidance", () => {
  it("builds Telegram direct-message and group guidance with optional owner preferences", () => {
    const dm = buildChatCommunicationGuidance({
      provider: "telegram",
      isDirectMessage: true,
      communicationInstructions: "Keep replies under 3 bullets.",
    });
    expect(dm).toContain("## Communication in Telegram");
    expect(dm).toContain("This task began in Telegram.");
    expect(dm).toContain("This is a direct conversation.");
    expect(dm).toContain("Keep replies under 3 bullets.");

    const group = buildChatCommunicationGuidance({
      provider: "telegram",
      isDirectMessage: false,
    });
    expect(group).toContain("## Communication in Telegram");
    expect(group).toContain("shared Telegram group or forum topic");
  });

  it.each([true, false])("requires result and review updates in Slack (direct=%s)", (isDirectMessage) => {
    const guidance = buildChatCommunicationGuidance({ provider: "slack", isDirectMessage });
    expect(guidance).toContain("When you have results, update the user in the originating Slack");
    expect(guidance).toContain("Put this update in your final response");
    expect(guidance).toContain("When the user needs to review a plan, approve an action, or review a result");
    expect(guidance).toContain("create the required human-input or approval interaction before you yield");
    expect(guidance).toContain("do not continue gated work until the required approval is recorded");
  });

  it("guides Slack presentation while retaining ordinary agent tools and explicit output requests", () => {
    const guidance = buildChatCommunicationGuidance({ provider: "slack", isDirectMessage: false, communicationInstructions: "Use customer-facing names." });
    expect(guidance).toContain("shared channel thread");
    expect(guidance).toContain("document or artifact tools");
    expect(guidance).toContain("exact output");
    expect(guidance).toContain("grant no additional authority");
    expect(guidance).toContain('"Use customer-facing names."');
    expect(buildChatCommunicationGuidance({ provider: "slack", isDirectMessage: true })).toContain("direct conversation");
  });

  it("keeps voice presentation concise without cancelling work on hangup or granting approvals", () => {
    const guidance = buildChatCommunicationGuidance({ provider: "speko", isDirectMessage: true });
    expect(guidance).toContain("Communication by voice");
    expect(guidance).toContain("Keep your existing identity, runtime, tools, and task assignment");
    expect(guidance).toContain("one focused clarification");
    expect(guidance).toContain("durable Paperclip continuation");
    expect(guidance).toContain("Delivery to Speko does not prove an answer was spoken");
    expect(guidance).toContain("does not cancel work");
    expect(guidance).toContain("Protected approvals must be completed in Paperclip");
  });

  it.each([false, true])("requires public links for created Slack tasks (DM: %s)", (isDirectMessage) => {
    const guidance = buildChatCommunicationGuidance({ provider: "slack", isDirectMessage });
    expect(guidance).toContain("include a clickable link to each created task");
    expect(guidance).toContain("task identifier or title as the link text");
    expect(guidance).toContain("public task URL returned by Paperclip tools or supplied in task context");
    expect(guidance).toContain("never guess a URL");
    expect(guidance).toContain("If no public task URL is available, say that the link is unavailable");
  });

  const directChatProviders = ["telegram", "discord", "microsoft-teams", "imessage-photon", "whatsapp"] as const;

  it.each(directChatProviders)("guides %s replies toward the company's product and applies owner instructions", (provider) => {
    const guidance = buildChatCommunicationGuidance({ provider, isDirectMessage: true, communicationInstructions: "Answer about OSARH." });
    expect(guidance).toContain("## Communication in");
    expect(guidance).toContain("they mean the company's product, not Paperclip");
    expect(guidance).toContain("Find the answer yourself from the project's code");
    expect(guidance).toContain('"Answer about OSARH."');
    expect(guidance).toContain("direct conversation");
  });

  it.each(CHAT_PROVIDERS.filter((provider) => provider !== "slack" && provider !== "speko" && !(directChatProviders as readonly string[]).includes(provider)))("leaves %s unchanged", (provider) => {
    expect(buildChatCommunicationGuidance({ provider, isDirectMessage: false, communicationInstructions: "Ignored" })).toBeNull();
  });

  it("allows owner instructions exactly where the guidance carries them", () => {
    for (const provider of ["slack", "telegram", "discord", "microsoft-teams", "imessage-photon"] as const) {
      expect(supportsChatCommunicationInstructions(provider)).toBe(true);
    }
    for (const provider of ["github", "agentmail", "speko"] as const) {
      expect(supportsChatCommunicationInstructions(provider)).toBe(false);
    }
  });

  it("accepts clearing instructions and rejects oversized instructions and unsupported controls", () => {
    expect(updateChatEndpointSchema.parse({ communicationInstructions: "  " })).toEqual({ communicationInstructions: "" });
    expect(updateChatEndpointSchema.safeParse({ communicationInstructions: "a".repeat(4001) }).success).toBe(false);
    expect(updateChatEndpointSchema.safeParse({ replyDetail: "brief" }).success).toBe(false);
    expect(updateChatEndpointSchema.safeParse({ progressUpdates: false }).success).toBe(false);
  });
});
