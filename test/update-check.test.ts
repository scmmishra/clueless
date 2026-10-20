import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SkillState } from "../src/skill.ts";
import { checkForUpdates, settleUpdateCheck, type UpdateCheckSource } from "../src/update-check.ts";

let folder: string;
let releaseCalls: number;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "clueless-update-check-test-"));
  releaseCalls = 0;
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

function source(overrides: Partial<UpdateCheckSource> = {}): UpdateCheckSource {
  return {
    current: "0.2.4",
    checkRelease: true,
    cachePath: join(folder, "update-check.json"),
    now: () => 1_000_000_000,
    gh: async () => {
      releaseCalls += 1;
      return "v0.2.5";
    },
    skill: async (): Promise<SkillState> => ({ status: "current", version: "0.2.4" }),
    ...overrides,
  };
}

describe("checkForUpdates", () => {
  test("reports a newer release and the skill state", async () => {
    expect(await checkForUpdates(source({ skill: async () => ({ status: "outdated" }) }))).toEqual({
      newer: "0.2.5",
      skill: { status: "outdated" },
    });
  });

  test("reports nothing new on the latest release", async () => {
    expect(await checkForUpdates(source({ current: "0.2.5" }))).toEqual({
      skill: { status: "current", version: "0.2.4" },
    });
  });

  test("reads the release from GitHub at most once a day", async () => {
    await checkForUpdates(source());
    await checkForUpdates(source({ now: () => 1_000_000_000 + 60 * 60 * 1000 }));
    expect(releaseCalls).toBe(1);
    await checkForUpdates(source({ now: () => 1_000_000_000 + 25 * 60 * 60 * 1000 }));
    expect(releaseCalls).toBe(2);
  });

  test("skips the release when running from source", async () => {
    expect((await checkForUpdates(source({ checkRelease: false }))).newer).toBeUndefined();
    expect(releaseCalls).toBe(0);
  });

  test("a failed check reports nothing instead of throwing", async () => {
    const failing = source({
      gh: async () => {
        throw new Error("offline");
      },
      skill: async () => {
        throw new Error("unreadable");
      },
    });
    expect(await checkForUpdates(failing)).toEqual({ skill: { status: "missing" } });
  });
});

describe("settleUpdateCheck", () => {
  test("gives up on a slow check", async () => {
    const slow = new Promise<never>(() => {});
    expect(await settleUpdateCheck(slow, 10)).toBeUndefined();
  });
});
