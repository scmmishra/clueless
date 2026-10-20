import { runGh, type GhRunner } from "./gh.ts";

// Where releases are published. The upgrade command and the update check both read it.
export const RELEASE_REPO = "scmmishra/clueless";

export async function latestVersion(gh: GhRunner = runGh, timeoutMs?: number): Promise<string> {
  const tag = await gh(["release", "view", "-R", RELEASE_REPO, "--json", "tagName", "--jq", ".tagName"], undefined, {
    timeoutMs,
  });
  return tag.replace(/^v/, "");
}
