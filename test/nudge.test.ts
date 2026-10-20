import { describe, expect, test } from "bun:test";
import { skillNudge } from "../src/nudge.ts";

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
