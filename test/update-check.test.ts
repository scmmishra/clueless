import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSkillState } from "../src/skill.ts";
import { checkForUpdates, recordPublished, type UpdateCheckSource } from "../src/update-check.ts";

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
    skillSha: async () => "abc",
    // Reports the SHA it was given, so a test can see which one reached it.
    skills: async (sha): Promise<AgentSkillState[]> => [{ agent: "claude", status: sha === "abc" ? "current" : "unchecked" }],
    ...overrides,
  };
}

describe("checkForUpdates", () => {
  test("reports a newer release and the skill state", async () => {
    expect(await checkForUpdates(source({ skills: async () => [{ agent: "codex", status: "outdated" }] }))).toEqual({
      newer: "0.2.5",
      skills: [{ agent: "codex", status: "outdated" }],
    });
  });

  test("reports nothing new on the latest release", async () => {
    expect(await checkForUpdates(source({ current: "0.2.5" }))).toEqual({
      skills: [{ agent: "claude", status: "current" }],
    });
  });

  test("reads the release from GitHub at most once a day", async () => {
    await checkForUpdates(source());
    await checkForUpdates(source({ now: () => 1_000_000_000 + 60 * 60 * 1000 }));
    expect(releaseCalls).toBe(1);
    await checkForUpdates(source({ now: () => 1_000_000_000 + 25 * 60 * 60 * 1000 }));
    expect(releaseCalls).toBe(2);
  });

  test("skips GitHub when running from source", async () => {
    expect(await checkForUpdates(source({ checkRelease: false }))).toEqual({
      skills: [{ agent: "claude", status: "unchecked" }],
    });
    expect(releaseCalls).toBe(0);
  });

  test("caches the skill SHA with the release", async () => {
    let shaCalls = 0;
    const counting = (now: number) =>
      source({
        now: () => now,
        skillSha: async () => {
          shaCalls += 1;
          return "abc";
        },
      });
    await checkForUpdates(counting(1_000_000_000));
    expect((await checkForUpdates(counting(1_000_000_000 + 60 * 60 * 1000))).skills[0]?.status).toBe("current");
    expect(shaCalls).toBe(1);
  });

  test("bounds the lookup with a timeout", async () => {
    let timeoutMs: number | undefined;
    await checkForUpdates(
      source({
        gh: async (_args, _input, options) => {
          timeoutMs = options?.timeoutMs;
          return "v0.2.5";
        },
      }),
    );
    expect(timeoutMs).toBeGreaterThan(0);
  });

  test("records a failed lookup, keeping the last known release, and waits a day to retry", async () => {
    const failing = (now: number) =>
      source({
        now: () => now,
        gh: async () => {
          releaseCalls += 1;
          throw new Error("offline");
        },
      });
    await checkForUpdates(source());
    const day = 25 * 60 * 60 * 1000;
    expect((await checkForUpdates(failing(1_000_000_000 + day))).newer).toBe("0.2.5");
    await checkForUpdates(failing(1_000_000_000 + day + 60 * 60 * 1000));
    expect(releaseCalls).toBe(2);
  });

  test("a failed check reports nothing instead of throwing", async () => {
    const failing = source({
      gh: async () => {
        throw new Error("offline");
      },
      skillSha: async () => {
        throw new Error("offline");
      },
      skills: async () => {
        throw new Error("unreadable");
      },
    });
    expect(await checkForUpdates(failing)).toEqual({ skills: [] });
  });
});

describe("recordPublished", () => {
  test("replaces a stale cached value without resetting the daily lookup", async () => {
    await checkForUpdates(source({ skillSha: async () => "old" }));
    const cachePath = join(folder, "update-check.json");
    await recordPublished({ skillSha: "abc" }, cachePath);
    expect(await Bun.file(cachePath).json()).toEqual({ checkedAt: 1_000_000_000, latest: "0.2.5", skillSha: "abc" });
    expect((await checkForUpdates(source({ skillSha: async () => "old" }))).skills[0]?.status).toBe("current");
    expect(releaseCalls).toBe(1);
  });

  test("writes nothing when there is no cache yet", async () => {
    const cachePath = join(folder, "update-check.json");
    await recordPublished({ latest: "0.2.9" }, cachePath);
    expect(await Bun.file(cachePath).exists()).toBe(false);
  });
});
