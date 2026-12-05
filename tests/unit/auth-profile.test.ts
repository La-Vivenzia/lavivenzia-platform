import { describe, expect, it } from "vitest";

import { combineProfileName, hasCompletedProfileName, splitProfileName } from "@/lib/auth-profile";

describe("auth profile helpers", () => {
  it("combines first and last name into a trimmed fullName", () => {
    expect(combineProfileName("Karan", "Patil")).toBe("Karan Patil");
    expect(combineProfileName("  Karan ", "  Patil  ")).toBe("Karan Patil");
  });

  it("handles missing last name or completely blank input", () => {
    expect(combineProfileName("Karan", "   ")).toBe("Karan");
    expect(combineProfileName("   ", "Patil")).toBe("Patil");
    expect(combineProfileName("   ", "")).toBeNull();
  });

  it("identifies whether an onboarding profile name is already present", () => {
    expect(hasCompletedProfileName("Karan Patil")).toBe(true);
    expect(hasCompletedProfileName("   ")).toBe(false);
    expect(hasCompletedProfileName("")).toBe(false);
    expect(hasCompletedProfileName(null)).toBe(false);
    expect(hasCompletedProfileName(undefined)).toBe(false);
  });

  it("splits full names cleanly while keeping compound surnames intact", () => {
    expect(splitProfileName("Karan Patil")).toEqual({
      firstName: "Karan",
      lastName: "Patil",
    });
    expect(splitProfileName("Karan Raj Patil")).toEqual({
      firstName: "Karan",
      lastName: "Raj Patil",
    });
    expect(splitProfileName("   ")).toEqual({
      firstName: "",
      lastName: "",
    });
  });
});
