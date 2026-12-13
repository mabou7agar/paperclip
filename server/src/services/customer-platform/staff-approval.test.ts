import { describe, expect, it } from "vitest";
import { qualifyingStaffRole } from "./staff-approval.js";

describe("staff approval roles", () => {
  it("accepts an allowed membership role, as before", () => {
    expect(qualifyingStaffRole({ membershipRole: "owner", chatRole: null, roles: ["owner"] })).toBe("owner");
    expect(qualifyingStaffRole({ membershipRole: "operator", chatRole: null, roles: ["owner"] })).toBeNull();
  });

  it("also accepts an allowed chat role (roleRouting.memberRoles) for an active member", () => {
    expect(qualifyingStaffRole({ membershipRole: "operator", chatRole: "support", roles: ["owner", "support"] })).toBe("support");
    expect(qualifyingStaffRole({ membershipRole: "operator", chatRole: "backend", roles: ["owner", "support"] })).toBeNull();
    // The membership role wins when both qualify.
    expect(qualifyingStaffRole({ membershipRole: "owner", chatRole: "support", roles: ["owner", "support"] })).toBe("owner");
  });

  it("never qualifies a viewer through a chat role, nor someone with no active membership", () => {
    expect(qualifyingStaffRole({ membershipRole: "viewer", chatRole: "support", roles: ["support"] })).toBeNull();
    expect(qualifyingStaffRole({ membershipRole: null, chatRole: "support", roles: ["support"] })).toBeNull();
  });
});
