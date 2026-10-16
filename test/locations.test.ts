import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLocation } from "../src/pipeline/locations.ts";
import type { Finding } from "../src/schema.ts";

const dir = await mkdtemp(join(tmpdir(), "clueless-locations-"));
await Bun.write(join(dir, "service.rb"), "line\n".repeat(50));
afterAll(() => rm(dir, { recursive: true, force: true }));

function finding(file: string, start: number, end: number): Finding {
  return {
    id: "f-1",
    reviewerId: "c1-defensiveness",
    level: "code",
    file,
    lines: { start, end },
    challengedDecision: "decision",
    evidence: "evidence",
    checked: [],
    assumptions: [],
    preExisting: false,
    consequence: "consequence",
    alternative: "alternative",
    tradeoff: "tradeoff",
  };
}

describe("checkLocation", () => {
  test("accepts a range inside the file", async () => {
    expect(await checkLocation(dir, finding("service.rb", 10, 20))).toBeUndefined();
  });

  test("flags a range past the end of the file", async () => {
    expect(await checkLocation(dir, finding("service.rb", 487, 503))).toContain("50 lines");
  });

  test("flags a missing file and a path outside the snapshot", async () => {
    expect(await checkLocation(dir, finding("missing.rb", 1, 2))).toContain("not in the reviewed snapshot");
    expect(await checkLocation(dir, finding("../etc/passwd", 1, 2))).toContain("outside");
  });
});
