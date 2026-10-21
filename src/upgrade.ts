import { chmod, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runGh, type GhRunner } from "./gh.ts";
import { latestVersion, RELEASE_REPO } from "./release.ts";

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

// Runs one named step of the upgrade. The CLI shows each step in its progress view. Describe turns the step's result
// into the detail shown next to it.
export type UpgradeStep = <T>(key: string, label: string, run: () => Promise<T>, describe?: (result: T) => string) => Promise<T>;

const runQuietly: UpgradeStep = (_key, _label, run) => run();

// Replaces the binary with the latest release. The download goes into a folder next to the binary first, so a failed
// download leaves the installed binary in place, and the final rename stays on one file system.
export async function upgrade(
  target: UpgradeTarget,
  gh: GhRunner = runGh,
  step: UpgradeStep = runQuietly,
): Promise<UpgradeResult> {
  const newer = (version: string) => Bun.semver.order(version, target.current) > 0;
  const latest = await step("release", "Latest release", () => latestVersion(gh), (version) =>
    newer(version) ? version : `${version} · you have it`,
  );
  if (!newer(latest)) return { status: "latest", version: target.current };

  const folder = await mkdtemp(join(dirname(target.binaryPath), ".clueless-upgrade-"));
  try {
    const download = await step(
      "download",
      "Download",
      async () => {
        await gh(["release", "download", `v${latest}`, "-R", RELEASE_REPO, "-p", RELEASE_ASSET, "-D", folder]);
        const path = join(folder, RELEASE_ASSET);
        await chmod(path, 0o755);
        return { path, bytes: Bun.file(path).size };
      },
      ({ bytes }) => `${RELEASE_ASSET} · ${Math.round(bytes / 1_000_000)} MB`,
    );
    await step(
      "verify",
      "Verify",
      async () => {
        const reported = await binaryVersion(download.path);
        if (reported !== latest) {
          throw new Error(`The downloaded binary reports version ${reported}, not ${latest}. Kept ${target.current}.`);
        }
        return reported;
      },
      (reported) => `reports ${reported}`,
    );
    await step("install", "Install", () => rename(download.path, target.binaryPath), () => target.binaryPath);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }

  return { status: "upgraded", from: target.current, to: latest };
}

async function binaryVersion(path: string): Promise<string> {
  const child = Bun.spawn([path, "--version"], { stdout: "pipe", stderr: "ignore" });
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return stdout.trim();
}
