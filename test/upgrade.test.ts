import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GhRunner } from "../src/gh.ts";
import { RELEASE_ASSET, upgrade, type UpgradeTarget } from "../src/upgrade.ts";

let folder: string;
let target: UpgradeTarget;

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "clueless-upgrade-test-"));
  target = { current: "0.2.3", binaryPath: join(folder, "clueless"), skillPath: join(folder, "SKILL.md") };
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
    if (args[0] === "api") return "# New skill";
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
    expect(await upgrade(target, gh)).toEqual({ status: "upgraded", from: "0.2.3", to: "0.2.4", skill: false });
    expect(await Bun.file(target.binaryPath).text()).toContain("echo 0.2.4");
    expect(existsSync(target.skillPath)).toBe(false);
    expect(readdirSync(folder)).toEqual(["clueless"]);
  });

  test("refreshes an installed skill", async () => {
    await Bun.write(target.skillPath, "# Old skill\n");
    const { gh } = fakeGh("0.2.4");
    expect(await upgrade(target, gh)).toMatchObject({ status: "upgraded", skill: true });
    expect(await Bun.file(target.skillPath).text()).toBe("# New skill\n");
  });

  test("keeps the old binary when the download reports another version", async () => {
    const { gh } = fakeGh("0.2.4", "0.2.2");
    await expect(upgrade(target, gh)).rejects.toThrow("reports version 0.2.2, not 0.2.4");
    expect(await Bun.file(target.binaryPath).text()).toBe("old binary");
    expect(readdirSync(folder)).toEqual(["clueless"]);
  });
});
