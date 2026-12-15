import { describe, expect, test } from "bun:test";
import { prerequisitesFor } from "../src/pipeline/preflight.ts";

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

  test("returns Git, Claude, and Codex checks for cross-provider relay runs", () => {
    const names = prerequisitesFor(new Set(["claude", "codex"])).map((p) => p.name);
    expect(names).toContain("Git");
    expect(names).toContain("Claude Code login");
    expect(names).toContain("Codex CLI");
    expect(names).toContain("Codex login");
  });
});
