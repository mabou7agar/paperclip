import { describe, expect, it } from "vitest";
import { decisionTone } from "./decision-verbs";

const tones = (accept: string, reject: string) => {
  const verbs = [{ id: "accept", label: accept }, { id: "reject", label: reject }];
  return verbs.map((verb) => decisionTone(verb, verbs));
};

describe("decision button colours", () => {
  it("marks only the harmful choice red", () => {
    expect(tones("Remove it", "Keep it")).toEqual(["destructive", "outline"]);
    expect(tones("Delete the old list", "Reject")).toEqual(["destructive", "outline"]);
    expect(tones("Keep it", "Remove it")).toEqual(["default", "destructive"]);
  });
  it("does not colour a plain no", () => {
    expect(tones("Publish", "Not yet")).toEqual(["default", "outline"]);
  });
  it("keeps the existing look of Approve and Reject", () => {
    expect(tones("Approve", "Reject")).toEqual(["default", "destructive"]);
    expect(decisionTone({ id: "request_revision", label: "Request revision" }, [])).toBe("outline");
  });
});
