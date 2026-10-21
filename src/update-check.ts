import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { BUILD_INFO } from "./build-info.ts";
import { runGh, type GhRunner } from "./gh.ts";
import { latestVersion } from "./release.ts";
import { agentSkillStates, fetchSkill, type AgentSkillState } from "./skill.ts";

const CACHE_PATH = join(homedir(), ".clueless", "update-check.json");
// The latest release and the published skill's SHA are read from GitHub at most once a day, including after a failed
// attempt.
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
  // The SHA of the skill published on main, read with the release.
  skillSha: () => Promise<string>;
  skills: (publishedSha: string | undefined) => Promise<AgentSkillState[]>;
};

const DEFAULT_SOURCE: UpdateCheckSource = {
  current: packageJson.version,
  checkRelease: BUILD_INFO !== undefined,
  cachePath: CACHE_PATH,
  now: Date.now,
  gh: runGh,
  skillSha: async () => (await fetchSkill(runGh, LOOKUP_TIMEOUT_MS)).sha,
  skills: (publishedSha) => agentSkillStates(publishedSha),
};

// A value is absent when no lookup of it has succeeded yet.
type Cache = { checkedAt: number; latest?: string; skillSha?: string };
type Published = Omit<Cache, "checkedAt">;

// Start it early and await it later, so the network call overlaps other work. It never rejects: a failed check
// reports nothing, because an update notice is never worth failing a command for.
export async function checkForUpdates(source: UpdateCheckSource = DEFAULT_SOURCE): Promise<UpdateStatus> {
  const { latest, skillSha } = source.checkRelease ? await lookUp(source).catch((): Published => ({})) : {};
  const skills = await source.skills(skillSha).catch((): AgentSkillState[] => []);
  const newer = latest && Bun.semver.order(latest, source.current) > 0 ? latest : undefined;
  return { ...(newer ? { newer } : {}), skills };
}

// A failed lookup is recorded too, keeping the last known value, so a bad network costs one lookup a day.
async function lookUp(source: UpdateCheckSource): Promise<Published> {
  const cache = await readCache(source.cachePath);
  if (cache && source.now() - cache.checkedAt < CHECK_INTERVAL_MS) return cache;
  const [latest, skillSha] = await Promise.all([
    latestVersion(source.gh, LOOKUP_TIMEOUT_MS).catch(() => cache?.latest),
    source.skillSha().catch(() => cache?.skillSha),
  ]);
  const published: Published = { ...(latest ? { latest } : {}), ...(skillSha ? { skillSha } : {}) };
  await mkdir(dirname(source.cachePath), { recursive: true });
  await Bun.write(source.cachePath, JSON.stringify({ checkedAt: source.now(), ...published } satisfies Cache));
  return published;
}

// A command that fetched a value anyway, such as skill update, records it, so the next review does not compare
// against a value cached before the change. The daily lookup keeps its schedule. Without a cache, the next check
// fetches everything, so there is nothing to correct.
export async function recordPublished(published: Published, cachePath: string = CACHE_PATH): Promise<void> {
  const cache = await readCache(cachePath);
  if (!cache) return;
  await Bun.write(cachePath, JSON.stringify({ ...cache, ...published } satisfies Cache));
}

async function readCache(path: string): Promise<Cache | undefined> {
  try {
    const cache = (await Bun.file(path).json()) as Partial<Cache>;
    const optionalString = (value: unknown) => value === undefined || typeof value === "string";
    const valid = typeof cache.checkedAt === "number" && optionalString(cache.latest) && optionalString(cache.skillSha);
    return valid ? (cache as Cache) : undefined;
  } catch {
    return undefined;
  }
}
