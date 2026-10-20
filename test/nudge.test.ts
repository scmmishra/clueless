import { describe, expect, test } from "bun:test";
import { skillNudge, updateNudge } from "../src/nudge.ts";

describe("skillNudge", () => {
  test("suggests installing a missing skill and updating an outdated one", () => {
    expect(skillNudge({ status: "missing" }).at(-1)).toBe("Run clueless skill install to add it.");
    expect(skillNudge({ status: "outdated" }).at(-1)).toBe("Run clueless skill update to update it.");
  });

  test("says nothing about a current skill or an unknown state", () => {
    expect(skillNudge({ status: "current", version: "0.2.4" })).toEqual([]);
    expect(skillNudge(undefined)).toEqual([]);
  });
});

describe("updateNudge", () => {
  test("mentions a newer release and an outdated skill", () => {
    expect(updateNudge({ newer: "0.2.5", skill: { status: "outdated" } })).toEqual([
      "Clueless 0.2.5 is available. Run clueless upgrade to install it.",
      "The agent skill is out of date. Run clueless skill update.",
    ]);
  });

  test("does not ask for a missing skill, and says nothing without a result", () => {
    expect(updateNudge({ skill: { status: "missing" } })).toEqual([]);
    expect(updateNudge(undefined)).toEqual([]);
  });
});
