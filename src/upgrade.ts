import { existsSync } from "node:fs";
import { chmod, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runGh, type GhRunner } from "./gh.ts";

export const RELEASE_REPO = "scmmishra/clueless";
// The asset name scripts/build.ts produces and install.sh downloads.
export const RELEASE_ASSET = "clueless-darwin-arm64";
export const SKILL_PATH = join(homedir(), ".claude", "skills", "clueless", "SKILL.md");

export type UpgradeTarget = {
  current: string;
  // The binary to replace.
  binaryPath: string;
  // The agent skill to refresh, if it is installed.
  skillPath: string;
};

export type UpgradeResult =
  | { status: "latest"; version: string }
  | { status: "upgraded"; from: string; to: string; skill: boolean };

export async function latestVersion(gh: GhRunner = runGh): Promise<string> {
  const tag = await gh(["release", "view", "-R", RELEASE_REPO, "--json", "tagName", "--jq", ".tagName"]);
  return tag.replace(/^v/, "");
}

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

  // The skill describes the commands, so it follows the binary. Only a skill the user installed is refreshed.
  const skill = existsSync(target.skillPath);
  if (skill) {
    const text = await gh([
      "api", `repos/${RELEASE_REPO}/contents/skills/clueless/SKILL.md?ref=v${latest}`,
      "-H", "Accept: application/vnd.github.raw",
    ]);
    await Bun.write(target.skillPath, `${text}\n`);
  }
  return { status: "upgraded", from: target.current, to: latest, skill };
}

async function binaryVersion(path: string): Promise<string> {
  const child = Bun.spawn([path, "--version"], { stdout: "pipe", stderr: "ignore" });
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return stdout.trim();
}
