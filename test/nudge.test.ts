import { describe, expect, test } from "bun:test";
import { skillNudge, updateNudge } from "../src/nudge.ts";

describe("skillNudge", () => {
  test("names the agents with an outdated skill, and those without one when asked to", () => {
    const states = [
      { agent: "claude" as const, status: "outdated" as const },
      { agent: "codex" as const, status: "missing" as const },
    ];
    expect(skillNudge(states, true)).toEqual([
      "The agent skill is out of date for Claude Code. Run clueless skill update.",
      "The agent skill is not installed for Codex. Run clueless skill install.",
    ]);
    expect(skillNudge(states, false)).toEqual([
      "The agent skill is out of date for Claude Code. Run clueless skill update.",
    ]);
  });

  test("says nothing about current skills or an unknown state", () => {
    expect(skillNudge([{ agent: "claude", status: "current", version: "0.2.4" }], true)).toEqual([]);
    expect(skillNudge(undefined, true)).toEqual([]);
  });
});

describe("updateNudge", () => {
  test("mentions a newer release and an outdated skill", () => {
    expect(updateNudge({ newer: "0.2.5", skills: [{ agent: "codex", status: "outdated" }] })).toEqual([
      "Clueless 0.2.5 is available. Run clueless upgrade to install it.",
      "The agent skill is out of date for Codex. Run clueless skill update.",
    ]);
  });

  test("does not ask for a missing skill, and says nothing without a result", () => {
    expect(updateNudge({ skills: [{ agent: "claude", status: "missing" }] })).toEqual([]);
    expect(updateNudge(undefined)).toEqual([]);
  });
});
