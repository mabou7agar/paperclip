export type DecisionTone = "default" | "outline" | "destructive";

const DESTROYS = /\b(delete|remove|erase|destroy|wipe|revoke|terminate)\b/i;
const REFUSES = /\b(reject|decline|deny)\b/i;

/** Whether a button's own words say that something will be gone. */
export function isDestructiveLabel(label: string): boolean {
  return DESTROYS.test(label);
}

/**
 * The colour of each button of one decision. Only the button's label counts:
 * its hidden description names the record ("Reject …"), not the consequence.
 * Red marks the one harmful choice, so when agreeing removes something, the
 * button that keeps it stays neutral.
 */
export function decisionTone(verb: { id: string; label: string }, all: readonly { id: string; label: string }[]): DecisionTone {
  if (isDestructiveLabel(verb.label)) return "destructive";
  if (verb.id === "accept" || verb.id === "approve") return "default";
  return REFUSES.test(verb.label) && !all.some((other) => isDestructiveLabel(other.label)) ? "destructive" : "outline";
}
