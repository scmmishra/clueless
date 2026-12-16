import { describe, expect, test } from "bun:test";
import { checkPrerequisites, MissingPrerequisiteError, prerequisitesFor, type Prerequisite } from "../src/pipeline/preflight.ts";

describe("prerequisitesFor", () => {
  test("returns Git and Claude checks for Claude-only runs", () => {
    const names = prerequisitesFor(new Set(["claude"])).map((p) => p.name);
    expect(names).toContain("Git");
    expect(names).toContain("Claude Code login");
    expect(names).not.toContain("Codex CLI");
    expect(names).not.toContain("Codex login");
  });

  test("returns Git and Codex checks for Codex-only runs", () => {
    const names = prerequisitesFor(new Set(["codex"])).map((p) => p.name);
    expect(names).toEqual(["Git", "Codex CLI", "Codex login"]);
  });

  test("returns Git and Antigravity checks for Antigravity-only runs", () => {
    const names = prerequisitesFor(new Set(["antigravity"])).map((p) => p.name);
    expect(names).toEqual(["Git", "Antigravity CLI", "Antigravity login"]);
  });

  test("returns Git, Claude, Codex, and Antigravity checks in preference order", () => {
    const names = prerequisitesFor(new Set(["antigravity", "codex", "claude"])).map((p) => p.name);
    expect(names).toContain("Git");
    expect(names).toContain("Claude Code login");
    expect(names).toContain("Codex CLI");
    expect(names).toContain("Codex login");
    expect(names).toContain("Antigravity CLI");
    expect(names).toContain("Antigravity login");
    expect(names.indexOf("Claude Code login")).toBeLessThan(names.indexOf("Codex CLI"));
    expect(names.indexOf("Codex login")).toBeLessThan(names.indexOf("Antigravity CLI"));
  });
});

describe("checkPrerequisites", () => {
  test("runs checks concurrently and throws the first failing prerequisite in order", async () => {
    const events: string[] = [];
    const checks: Prerequisite[] = [
      {
        name: "Slow first",
        fix: "Fix first.",
        check: async () => {
          events.push("start:first");
          await Bun.sleep(25);
          events.push("end:first");
          return false;
        },
      },
      {
        name: "Fast second",
        fix: "Fix second.",
        check: async () => {
          events.push("start:second");
          await Bun.sleep(5);
          events.push("end:second");
          return false;
        },
      },
    ];

    let caught: unknown;
    try {
      await checkPrerequisites(checks);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MissingPrerequisiteError);
    expect((caught as MissingPrerequisiteError).prerequisite.name).toBe("Slow first");
    // Both started before either finished.
    expect(events.slice(0, 2)).toEqual(["start:first", "start:second"]);
    expect(events.indexOf("end:second")).toBeLessThan(events.indexOf("end:first"));
  });
});
