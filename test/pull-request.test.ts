import { describe, expect, test } from "bun:test";
import { choosePullRequest, repoFromRemoteUrl, type PullRequest } from "../src/pipeline/pull-request.ts";

const reviewed = "a".repeat(40);

function pullRequest(number: number, state: string, headRefOid: string, updatedAt: string): PullRequest {
  return { number, title: `PR ${number}`, body: "", url: `https://github.com/o/r/pull/${number}`, state, headRefOid, updatedAt };
}

describe("repoFromRemoteUrl", () => {
  test("reads SSH, scp-style, and HTTPS remotes", () => {
    expect(repoFromRemoteUrl("git@github.com:chatwoot/chatwoot.git")).toBe("github.com/chatwoot/chatwoot");
    expect(repoFromRemoteUrl("https://github.com/chatwoot/chatwoot.git\n")).toBe("github.com/chatwoot/chatwoot");
    expect(repoFromRemoteUrl("https://github.com/chatwoot/chatwoot")).toBe("github.com/chatwoot/chatwoot");
    expect(repoFromRemoteUrl("ssh://git@github.example.com:2222/team/app.git")).toBe("github.example.com/team/app");
  });

  test("rejects a local path", () => {
    expect(repoFromRemoteUrl("/srv/git/app")).toBeUndefined();
  });
});

describe("choosePullRequest", () => {
  test("prefers the pull request whose head is the reviewed commit", () => {
    const chosen = choosePullRequest(
      [pullRequest(1, "OPEN", "b".repeat(40), "2026-10-02T00:00:00Z"), pullRequest(2, "CLOSED", reviewed, "2026-10-01T00:00:00Z")],
      reviewed,
    );
    expect(chosen?.number).toBe(2);
  });

  test("then an open one, then the latest updated", () => {
    const older = "c".repeat(40);
    expect(
      choosePullRequest(
        [pullRequest(1, "CLOSED", older, "2026-10-03T00:00:00Z"), pullRequest(2, "OPEN", older, "2026-10-01T00:00:00Z")],
        reviewed,
      )?.number,
    ).toBe(2);
    expect(
      choosePullRequest(
        [pullRequest(1, "CLOSED", older, "2026-10-01T00:00:00Z"), pullRequest(2, "MERGED", older, "2026-10-03T00:00:00Z")],
        reviewed,
      )?.number,
    ).toBe(2);
  });

  test("returns nothing when there are no pull requests", () => {
    expect(choosePullRequest([], reviewed)).toBeUndefined();
  });
});
