import { describe, expect, test } from "bun:test";
import { styleText } from "node:util";
import {
  boardBody,
  boardCount,
  costCell,
  layoutRow,
  layoutTableRow,
  tableColumnWidth,
  type BoardEntry,
  type Painter,
  type SessionCost,
} from "../src/progress.ts";

const ROW_WIDTH = 77;

describe("layoutRow", () => {
  test("puts a stage's count and its tasks' counts in the same column", () => {
    const stage = layoutRow({ label: "Review", count: "13", unit: "findings", detail: "from 11 sessions", time: "1m 42s", cost: "$1.20" });
    const task = layoutRow({ count: "1", unit: "correctness", detail: "Lens prompts", time: "22s", cost: "$0.30" });
    expect(stage.indexOf("13") + 1).toBe(task.indexOf("1"));
    expect(stage.indexOf("findings")).toBe(task.indexOf("correctness"));
    expect(stage.length).toBe(task.length);
  });

  test("fits a full row in 80 columns with its three-column prefix", () => {
    const row = layoutRow({ label: "Dedupe", count: "7", model: "sonnet:medium", unit: "candidates", detail: "from 12 findings", time: "37s", cost: "$0.14" });
    expect(row.length).toBe(ROW_WIDTH);
  });

  test("lets a name span the model and unit columns", () => {
    const named = layoutRow({ count: "✓", name: "multiple-phone-holders", detail: "medium priority", time: "31s", cost: "$0.35" });
    const split = layoutRow({ count: "1", model: "opus:high", unit: "correctness", detail: "Slice", time: "4m 21s", cost: "$1.19" });
    expect(named.indexOf("medium priority")).toBe(split.indexOf("Slice"));
    expect(named.length).toBe(split.length);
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

  test("puts a note after the cost, and trims the space left by empty cells", () => {
    expect(layoutRow({ count: "■", unit: "contracts", time: "5s", cost: "$0.02", note: "timed out" })).toMatch(/\$0\.02 {2}timed out$/);
    expect(layoutRow({ label: "Report", count: "1", unit: "finding" })).toBe(`Report${" ".repeat(10)}1${" ".repeat(16)}finding`);
  });
});

describe("layoutTableRow", () => {
  const columns = (texts: string[]) =>
    texts.map((text, index) => ({ text, width: tableColumnWidth(["correctness", "contracts", "structure"][index] ?? text) }));

  test("lines its time and cost up with the other rows", () => {
    const stage = layoutRow({ label: "Review", count: "12", unit: "findings", detail: "from 5 sessions", time: "9m 47s", cost: "$2.71" });
    const row = layoutTableRow({ name: "opus:high", columns: columns(["1", "1", "3"]), turns: "67", tokens: "206k", time: "4m 27s", cost: "$2.71" });
    expect(row.length).toBe(stage.length);
    expect(row.indexOf("4m 27s")).toBe(stage.indexOf("9m 47s"));
  });

  test("keeps the time column in place with fewer lens columns", () => {
    const three = layoutTableRow({ name: "opus:high", columns: columns(["1", "1", "3"]), time: "4m 27s", cost: "$2.71" });
    const one = layoutTableRow({ name: "opus:high", columns: columns(["1"]), time: "4m 27s", cost: "$2.71" });
    expect(one.indexOf("4m 27s")).toBe(three.indexOf("4m 27s"));
  });

  test("puts each lens count under its header", () => {
    const header = layoutTableRow({ name: "", columns: columns(["correctness", "contracts", "structure"]), time: "time" });
    const row = layoutTableRow({ name: "neon:high", columns: columns(["4", "3", "—"]), time: "9m 47s" });
    expect(row.indexOf("4")).toBe(header.indexOf("correctness") + "correctness".length - 1);
    expect(row.indexOf("—")).toBe(header.indexOf("structure") + "structure".length - 1);
  });
});

describe("costCell", () => {
  const session = (costUsd: number, priced: boolean): SessionCost => ({ name: "s", model: "m", turns: 1, tokens: 1, costUsd, priced });

  test("sums priced sessions", () => {
    expect(costCell([session(1.2, true), session(0.3, true)])).toBe("$1.50");
  });

  test("reads n/a when a session reports no cost, because its cost of 0 is unknown", () => {
    expect(costCell([session(0, false)])).toBe("n/a");
    expect(costCell([session(1, true), session(0, false)])).toBe("n/a");
  });

  test("is empty for a step that ran no session", () => {
    expect(costCell([])).toBe("");
  });
});

// Plain text, a fixed spinner frame and a fixed clock, so board lines compare as strings.
const plain: Painter = { style: (_format, text) => text, spinner: "◒", now: 600_000 };
const LENS_COLUMNS = ["correctness", "contracts", "structure"];

function session(name: string, model: string, turns: number, tokens: number, costUsd: number, priced = true): [string, SessionCost] {
  return [name, { name, model, turns, tokens, costUsd, priced }];
}

function lens(key: string, row: string, column: string, fields: Partial<BoardEntry>): BoardEntry {
  return { key, label: column, row, column, group: "Slice", status: "done", startedAt: 0, ...fields };
}

describe("boardBody as a review table", () => {
  // Run calm-eagle-4x5: opus and neon in parallel on one slice. Times are seconds from the board start.
  const entries = [
    lens("opus:correctness", "opus:high", "correctness", { startedAt: 6_000, endedAt: 266_600, count: 1 }),
    lens("opus:contracts", "opus:high", "contracts", { startedAt: 6_000, endedAt: 248_500, count: 1 }),
    lens("neon:correctness", "neon:high", "correctness", { endedAt: 562_900, count: 4 }),
    lens("neon:contracts", "neon:high", "contracts", { endedAt: 586_500, count: 3 }),
    lens("opus:structure", "opus:high", "structure", { endedAt: 136_300, count: 3, group: "Whole branch" }),
  ];
  const stats = new Map([
    session("opus:correctness", "claude-opus-5-5", 24, 94_730, 1.188),
    session("opus:contracts", "claude-opus-5-5", 25, 69_062, 0.977),
    session("opus:structure", "claude-opus-5-5", 18, 42_664, 0.545),
    session("neon:correctness", "gemini-4-neon", 65, 330_013, 0, false),
    session("neon:contracts", "gemini-4-neon", 62, 325_592, 0, false),
  ]);

  test("gives each reviewer one row with its findings per lens, turns, tokens, finish time and cost", () => {
    const lines = boardBody({ startedAt: 0, columns: LENS_COLUMNS, entries }, stats, plain);
    expect(lines.map((line) => line.split(/\s+/).filter(Boolean))).toEqual([
      ["correctness", "contracts", "structure", "turns", "tokens", "time", "cost"],
      ["opus:high", "1", "1", "3", "67", "206.5k", "4m", "27s", "$2.71"],
      ["neon:high", "4", "3", "—", "127", "655.6k", "9m", "47s", "n/a"],
    ]);
  });

  test("fits every line in 80 columns with its guide prefix", () => {
    for (const line of boardBody({ startedAt: 0, columns: LENS_COLUMNS, entries }, stats, plain)) {
      expect(line.length + 3).toBeLessThanOrEqual(80);
    }
  });

  test("shows a running lens with a spinner and its findings so far, and no cost until the reviewer ends", () => {
    const running = entries.map((entry) => (entry.row === "neon:high" ? { ...entry, status: "running" as const, endedAt: undefined, count: undefined } : entry));
    const [, , neon] = boardBody({ startedAt: 0, columns: LENS_COLUMNS, entries: running }, new Map(), { ...plain, now: 300_000 });
    expect(neon?.split(/\s+/).filter(Boolean)).toEqual(["neon:high", "◒", "0", "◒", "0", "—", "5m", "00s"]);
  });

  test("marks a failed lens in its cell and prints the message under the table", () => {
    const failed = [...entries, lens("astra:contracts", "astra:medium", "contracts", { status: "failed", note: "usage limit reached" })];
    const lines = boardBody({ startedAt: 0, columns: LENS_COLUMNS, entries: failed }, stats, plain);
    expect(lines.at(-2)).toContain("■ 0");
    expect(lines.at(-1)).toBe("■ astra:medium contracts · Slice: usage limit reached");
  });

  test("keeps one column per active lens", () => {
    const only = entries.filter((entry) => entry.column === "correctness" && entry.row === "opus:high");
    const lines = boardBody({ startedAt: 0, columns: ["correctness"], entries: only }, stats, plain);
    expect(lines.map((line) => line.split(/\s+/).filter(Boolean))).toEqual([
      ["correctness", "turns", "tokens", "time", "cost"],
      ["opus:high", "1", "24", "94.7k", "4m", "27s", "$1.19"],
    ]);
  });
});

describe("boardBody as a verify list", () => {
  const verify = (key: string, label: string, fields: Partial<BoardEntry>): BoardEntry => ({ key, label, status: "done", startedAt: 0, ...fields });
  const recheck = (key: string, parent: string, fields: Partial<BoardEntry>): BoardEntry => verify(key, "↳ recheck", { parent, ...fields });

  test("puts each recheck under the candidate it rechecks", () => {
    const entries = [
      verify("verify-1", "lock-key-scope", { passed: true, detail: "medium priority" }),
      verify("verify-2", "advisory-lock-query-cache", { passed: false, detail: "speculative" }),
      verify("verify-3", "lock-namespace-registry", { passed: false, detail: "low impact nit" }),
      recheck("verify-recheck-1", "verify-2", { passed: false, detail: "speculative" }),
    ];
    const names = boardBody({ startedAt: 0, entries }, new Map(), plain).map((line) => line.split(/\s+/).filter(Boolean).slice(0, 3).join(" "));
    expect(names).toEqual(["✓ lock-key-scope medium", "✗ advisory-lock-query-cache speculative", "✗ ↳ recheck", "✗ lock-namespace-registry low"]);
  });

  test("shows the recheck's decision on the candidate when the recheck overturns a drop", () => {
    const entries = [verify("verify-1", "tax-null-crash", { passed: false, detail: "speculative" }), recheck("verify-recheck-1", "verify-1", { passed: true, detail: "medium priority" })];
    const [candidate] = boardBody({ startedAt: 0, entries }, new Map(), plain);
    expect(candidate).toMatch(/^ +✓ {2}tax-null-crash +overturned$/);
  });
});

describe("boardCount", () => {
  const entry = (key: string, fields: Partial<BoardEntry>): BoardEntry => ({ key, label: key, status: "done", ...fields });

  test("counts each candidate once by its final decision, so a recheck never counts twice", () => {
    const entries = [
      entry("verify-1", { passed: true }),
      entry("verify-2", { passed: false }),
      entry("verify-recheck-1", { passed: true, parent: "verify-2" }),
      entry("verify-3", { passed: false }),
      entry("verify-recheck-2", { passed: false, parent: "verify-3" }),
    ];
    expect(boardCount(entries, entries)).toBe(2);
  });

  test("sums the counts of tasks that do not decide one item", () => {
    const entries = [entry("opus:correctness", { count: 1 }), entry("verify-1", { count: 2 })];
    expect(boardCount(entries, entries)).toBe(3);
  });
});
