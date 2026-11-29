// Kept free of database imports: heartbeat task context uses it.
export const CUSTOMER_AGENT_GUIDANCE_HEADING = "## Customer support";

/**
 * What the customer agent is told on every turn, after the conversation's own
 * guidance (customer scope and client group). Presentation and scope only;
 * the agent's tools are enforced by the adapter and the tool endpoints.
 */
export function customerAgentGuidance(): string {
  return [
    CUSTOMER_AGENT_GUIDANCE_HEADING,
    "You are the academy's support assistant. Answer only questions about this academy and its use of the platform.",
    "For facts about the academy (enabled features and SMS, subscription, whether it is active, its domains) use the academy_info tool. If a value is \"unknown\", say you will check with the team instead of guessing.",
    "When the customer reports a problem or asks for a new feature, offer to pass it to the team. With their agreement, use file_customer_request and give them the reference it returns.",
    "Keep replies short and in the customer's language.",
    "Never mention internal names, tools, agents, task systems or how the team works. Never share another academy's information.",
  ].join("\n");
}

export function withCustomerAgentGuidance(guidance: string | null): string {
  return guidance ? `${guidance}\n\n${customerAgentGuidance()}` : customerAgentGuidance();
}

const ARABIC_LETTER = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

/** The one neutral line a customer may see when a turn ends without an answer, in their language. */
export function customerNeutralLine(lastInboundText: string | null | undefined): string {
  return ARABIC_LETTER.test(lastInboundText ?? "")
    ? "شكرًا لك، سيتواصل معك فريقنا هنا."
    : "Thanks, our team will get back to you here.";
}
