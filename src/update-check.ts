import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { BUILD_INFO } from "./build-info.ts";
import { runGh, type GhRunner } from "./gh.ts";
import { skillState, type SkillState } from "./skill.ts";
import { latestVersion } from "./upgrade.ts";

const CACHE_PATH = join(homedir(), ".clueless", "update-check.json");
// The latest release is read from GitHub at most once a day.
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type UpdateStatus = {
  // Set when a release newer than this Clueless exists.
  newer?: string;
  skill: SkillState;
};

export type UpdateCheckSource = {
  current: string;
  // False when running from source, which is updated with git instead.
  checkRelease: boolean;
  cachePath: string;
  now: () => number;
  gh: GhRunner;
  skill: () => Promise<SkillState>;
};

const DEFAULT_SOURCE: UpdateCheckSource = {
  current: packageJson.version,
  checkRelease: BUILD_INFO !== undefined,
  cachePath: CACHE_PATH,
  now: Date.now,
  gh: runGh,
  skill: () => skillState(),
};

type Cache = { checkedAt: number; latest: string };

// Start it early and await it later, so the network call overlaps other work. It never rejects: a failed check
// reports nothing, because an update notice is never worth failing a command for.
export async function checkForUpdates(source: UpdateCheckSource = DEFAULT_SOURCE): Promise<UpdateStatus> {
  const [latest, skill] = await Promise.all([
    source.checkRelease ? latestRelease(source).catch(() => undefined) : undefined,
    source.skill().catch((): SkillState => ({ status: "missing" })),
  ]);
  const newer = latest && Bun.semver.order(latest, source.current) > 0 ? latest : undefined;
  return { ...(newer ? { newer } : {}), skill };
}

async function latestRelease(source: UpdateCheckSource): Promise<string> {
  const cache = await readCache(source.cachePath);
  if (cache && source.now() - cache.checkedAt < CHECK_INTERVAL_MS) return cache.latest;
  const latest = await latestVersion(source.gh);
  await mkdir(dirname(source.cachePath), { recursive: true });
  await Bun.write(source.cachePath, JSON.stringify({ checkedAt: source.now(), latest } satisfies Cache));
  return latest;
}

async function readCache(path: string): Promise<Cache | undefined> {
  try {
    const cache = (await Bun.file(path).json()) as Partial<Cache>;
    return typeof cache.checkedAt === "number" && typeof cache.latest === "string" ? (cache as Cache) : undefined;
  } catch {
    return undefined;
  }
}

// Waits for the check, up to a limit, so a slow network never delays the end of a command.
export async function settleUpdateCheck(check: Promise<UpdateStatus>, limitMs: number): Promise<UpdateStatus | undefined> {
  let timer: Timer | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  try {
    return await Promise.race([check, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
