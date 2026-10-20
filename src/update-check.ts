import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { BUILD_INFO } from "./build-info.ts";
import { runGh, type GhRunner } from "./gh.ts";
import { latestVersion } from "./release.ts";
import { agentSkillStates, type AgentSkillState } from "./skill.ts";

const CACHE_PATH = join(homedir(), ".clueless", "update-check.json");
// The latest release is read from GitHub at most once a day, including after a failed attempt.
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
// A review starts the check first and awaits it last, so the lookup has the whole review to finish. A command with
// nothing to review waits this long at most.
const LOOKUP_TIMEOUT_MS = 3000;

export type UpdateStatus = {
  // Set when a release newer than this Clueless exists.
  newer?: string;
  skills: AgentSkillState[];
};

export type UpdateCheckSource = {
  current: string;
  // False when running from source, which is updated with git instead.
  checkRelease: boolean;
  cachePath: string;
  now: () => number;
  gh: GhRunner;
  skills: () => Promise<AgentSkillState[]>;
};

const DEFAULT_SOURCE: UpdateCheckSource = {
  current: packageJson.version,
  checkRelease: BUILD_INFO !== undefined,
  cachePath: CACHE_PATH,
  now: Date.now,
  gh: runGh,
  skills: () => agentSkillStates(),
};

// latest is absent when no lookup has succeeded yet.
type Cache = { checkedAt: number; latest?: string };

// Start it early and await it later, so the network call overlaps other work. It never rejects: a failed check
// reports nothing, because an update notice is never worth failing a command for.
export async function checkForUpdates(source: UpdateCheckSource = DEFAULT_SOURCE): Promise<UpdateStatus> {
  const [latest, skills] = await Promise.all([
    source.checkRelease ? latestRelease(source).catch(() => undefined) : undefined,
    source.skills().catch((): AgentSkillState[] => []),
  ]);
  const newer = latest && Bun.semver.order(latest, source.current) > 0 ? latest : undefined;
  return { ...(newer ? { newer } : {}), skills };
}

// A failed lookup is recorded too, keeping the last known release, so a bad network costs one lookup a day.
async function latestRelease(source: UpdateCheckSource): Promise<string | undefined> {
  const cache = await readCache(source.cachePath);
  if (cache && source.now() - cache.checkedAt < CHECK_INTERVAL_MS) return cache.latest;
  const latest = await latestVersion(source.gh, LOOKUP_TIMEOUT_MS).catch(() => cache?.latest);
  await mkdir(dirname(source.cachePath), { recursive: true });
  await Bun.write(source.cachePath, JSON.stringify({ checkedAt: source.now(), ...(latest ? { latest } : {}) } satisfies Cache));
  return latest;
}

async function readCache(path: string): Promise<Cache | undefined> {
  try {
    const cache = (await Bun.file(path).json()) as Partial<Cache>;
    const valid = typeof cache.checkedAt === "number" && (cache.latest === undefined || typeof cache.latest === "string");
    return valid ? (cache as Cache) : undefined;
  } catch {
    return undefined;
  }
}
