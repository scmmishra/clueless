import { describe, expect, test } from "bun:test";
import { styleText } from "node:util";
import { layoutRow } from "../src/progress.ts";

describe("layoutRow", () => {
  test("puts a stage's count and its tasks' counts in the same column", () => {
    const stage = layoutRow({ label: "Review", count: "13", unit: "findings", detail: "from 11 sessions", time: "1m 42s" });
    const task = layoutRow({ count: "1", unit: "correctness", detail: "Lens prompts", time: "22s" });
    expect(stage.indexOf("13") + 1).toBe(task.indexOf("1"));
    expect(stage.indexOf("findings")).toBe(task.indexOf("correctness"));
    expect(stage.length).toBe(task.length);
  });

  test("gives styled cells the width of their text", () => {
    const bold = (text: string) => styleText("bold", text, { validateStream: false });
    const plain = layoutRow({ label: "Plan", count: "5", unit: "slices", time: "1m 16s" });
    const styled = layoutRow({ label: bold("Plan"), count: bold("5"), unit: "slices", time: "1m 16s" });
    expect(Bun.stripANSI(styled)).toBe(plain);
  });

  test("pushes the rest of the row right when a cell is longer than its column, keeping one space", () => {
    const row = layoutRow({ label: "Prerequisites and more", detail: "ready" });
    expect(row).toContain("Prerequisites and more ");
    expect(row.trimEnd().endsWith("ready")).toBe(true);
  });

  test("puts a note after the time, and trims the space left by empty cells", () => {
    expect(layoutRow({ count: "■", unit: "contracts", time: "5s", note: "timed out" })).toMatch(/5s {2}timed out$/);
    expect(layoutRow({ label: "Report", count: "1", unit: "finding" })).toBe(`Report${" ".repeat(11)}1  finding`);
  });
});
