import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GhRunner } from "../src/gh.ts";
import { RELEASE_ASSET, upgrade, type UpgradeStep, type UpgradeTarget } from "../src/upgrade.ts";

let folder: string;
let target: UpgradeTarget;

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "clueless-upgrade-test-"));
  target = { current: "0.2.3", binaryPath: join(folder, "clueless") };
  await Bun.write(target.binaryPath, "old binary");
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

// The release download writes a script that prints the given version, standing in for the binary.
function fakeGh(latest: string, reports = latest) {
  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args.slice(0, 2).join(" "));
    if (args[0] === "release" && args[1] === "view") return `v${latest}`;
    if (args[0] === "release" && args[1] === "download") {
      await Bun.write(join(args[args.indexOf("-D") + 1] ?? "", RELEASE_ASSET), `#!/bin/sh\necho ${reports}\n`);
      return "";
    }
    return "";
  };
  return { gh, calls };
}

describe("upgrade", () => {
  test("does nothing on the latest release", async () => {
    const { gh, calls } = fakeGh("0.2.3");
    expect(await upgrade(target, gh)).toEqual({ status: "latest", version: "0.2.3" });
    expect(calls).toEqual(["release view"]);
    expect(await Bun.file(target.binaryPath).text()).toBe("old binary");
  });

  test("replaces the binary with a newer release", async () => {
    const { gh } = fakeGh("0.2.4");
    expect(await upgrade(target, gh)).toEqual({ status: "upgraded", from: "0.2.3", to: "0.2.4" });
    expect(await Bun.file(target.binaryPath).text()).toContain("echo 0.2.4");
    expect(readdirSync(folder)).toEqual(["clueless"]);
  });

  test("keeps the old binary when the download reports another version", async () => {
    const { gh } = fakeGh("0.2.4", "0.2.2");
    await expect(upgrade(target, gh)).rejects.toThrow("reports version 0.2.2, not 0.2.4");
    expect(await Bun.file(target.binaryPath).text()).toBe("old binary");
    expect(readdirSync(folder)).toEqual(["clueless"]);
  });
});

describe("upgrade steps", () => {
  // Records each step and how it ended, the way the progress view shows them.
  function recorder() {
    const steps: string[] = [];
    const step: UpgradeStep = async (key, _label, run, describe) => {
      try {
        const result = await run();
        steps.push(`${key}: ${describe?.(result) ?? "done"}`);
        return result;
      } catch (error) {
        steps.push(`${key} failed`);
        throw error;
      }
    };
    return { steps, step };
  }

  test("reports each step of an upgrade", async () => {
    const { steps, step } = recorder();
    await upgrade(target, fakeGh("0.2.4").gh, step);
    expect(steps).toEqual([
      "release: 0.2.4",
      `download: ${RELEASE_ASSET} · 0 MB`,
      "verify: reports 0.2.4",
      `install: ${target.binaryPath}`,
    ]);
  });

  test("stops after the release step when there is nothing newer", async () => {
    const { steps, step } = recorder();
    await upgrade(target, fakeGh("0.2.3").gh, step);
    expect(steps).toEqual(["release: 0.2.3 · you have it"]);
  });

  test("marks the step that failed", async () => {
    const { steps, step } = recorder();
    await expect(upgrade(target, fakeGh("0.2.4", "0.2.2").gh, step)).rejects.toThrow("reports version 0.2.2");
    expect(steps).toEqual(["release: 0.2.4", `download: ${RELEASE_ASSET} · 0 MB`, "verify failed"]);
  });
});
