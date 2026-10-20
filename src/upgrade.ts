import { chmod, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runGh, type GhRunner } from "./gh.ts";
import { latestVersion, RELEASE_REPO } from "./release.ts";
import type { AgentSkillState } from "./skill.ts";

// The asset name scripts/build.ts produces and install.sh downloads.
export const RELEASE_ASSET = "clueless-darwin-arm64";

export type UpgradeTarget = {
  current: string;
  // The binary to replace.
  binaryPath: string;
};

export type UpgradeResult =
  | { status: "latest"; version: string }
  | { status: "upgraded"; from: string; to: string };

// Replaces the binary with the latest release. The download goes into a folder next to the binary first, so a failed
// download leaves the installed binary in place, and the final rename stays on one file system.
export async function upgrade(target: UpgradeTarget, gh: GhRunner = runGh): Promise<UpgradeResult> {
  const latest = await latestVersion(gh);
  if (Bun.semver.order(latest, target.current) <= 0) return { status: "latest", version: target.current };

  const folder = await mkdtemp(join(dirname(target.binaryPath), ".clueless-upgrade-"));
  try {
    await gh(["release", "download", `v${latest}`, "-R", RELEASE_REPO, "-p", RELEASE_ASSET, "-D", folder]);
    const download = join(folder, RELEASE_ASSET);
    await chmod(download, 0o755);
    const reported = await binaryVersion(download);
    if (reported !== latest) throw new Error(`The downloaded binary reports version ${reported}, not ${latest}. Kept ${target.current}.`);
    await rename(download, target.binaryPath);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }

  return { status: "upgraded", from: target.current, to: latest };
}

// The skill state as the new binary sees it. This process is the old binary, and it carries the old skill.
export async function skillStateOf(binaryPath: string): Promise<AgentSkillState[] | undefined> {
  try {
    const child = Bun.spawn([binaryPath, "skill", "status", "--json"], { stdout: "pipe", stderr: "ignore" });
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (exitCode !== 0) return undefined;
    const states: unknown = JSON.parse(stdout);
    return Array.isArray(states) ? (states as AgentSkillState[]) : undefined;
  } catch {
    return undefined;
  }
}

async function binaryVersion(path: string): Promise<string> {
  const child = Bun.spawn([path, "--version"], { stdout: "pipe", stderr: "ignore" });
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return stdout.trim();
}
