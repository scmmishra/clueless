import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUSY_TIMEOUT_MS, History } from "../src/history.ts";
import { RUN_NAME_PATTERN } from "../src/run-name.ts";
import type { PreparedReview } from "../src/pipeline/prepare.ts";
import type { Finding } from "../src/schema.ts";

const prepared = {
  repoPath: "/repo",
  refs: {
    currentBranch: "feature",
    currentCommit: "a".repeat(40),
    baseBranch: "origin/main",
    baseCommit: "b".repeat(40),
    mergeBase: "c".repeat(40),
  },
  changedFiles: [{ path: "src/cache.ts", status: "modified" }],
  commits: [{ sha: "a".repeat(40), subject: "feat: add a cache", body: "" }],
} as unknown as PreparedReview;

const finding: Finding = {
  id: "97-1",
  reviewerId: "97",
  level: "code",
  file: "src/cache.ts",
  lines: { start: 10, end: 42 },
  challengedDecision: "Adds a custom LRU cache.",
  evidence: "src/cache.ts:10-42 reimplements eviction.",
  checked: [],
  assumptions: [],
  preExisting: false,
  consequence: "Two cache implementations to maintain.",
  alternative: "Reuse the existing cache.",
  tradeoff: "The existing cache has no TTL support.",
};

function session(name: string, systemPrompt: string) {
  return {
    name,
    model: "claude-haiku-5-5",
    systemPrompt,
    prompt: "Review the change.",
    durationMs: 1000,
    usage: { turns: 3, costUsd: 0.01, modelUsage: {} },
  };
}

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clueless-history-"));
  path = join(dir, "nested", "history.sqlite");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("History", () => {
  test("waits for another process's write lock instead of failing at once", () => {
    const history = History.open(path);
    const { db } = history as unknown as { db: Database };
    expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: BUSY_TIMEOUT_MS });
    history.close();
  });

  test("records a run with its sessions, findings and groups", async () => {
    const history = History.open(path);
    const run = await history.startRun({ prepared, model: "claude-haiku-5-5", debug: true });
    run.recordSession(session("97", "shared prompt"));
    run.recordSession(session("brooks-lint", "shared prompt"));
    run.recordSession({ ...session("alternatives", "own prompt"), usage: undefined, error: "timed out after 900s" });
    run.recordSession({ ...session("contracts", "shared prompt"), sessionId: "2f1c9a4e-session" });
    run.recordFindings({
      reviewerResults: [{ reviewerId: "97", status: "completed", findings: [finding] }],
      compile: {
        compiled: {
          groups: [
            {
              id: "G1",
              level: "code",
              priority: "low",
              summary: "Custom cache.",
              sourceFindingIds: ["97-1"],
              decision: "Adds a cache.",
              evidence: ["src/cache.ts:10-42"],
              consequence: "Two caches.",
              tradeoff: "No TTL.",
              remedies: ["Reuse the cache."],
              contradictions: [],
            },
          ],
        },
      },
    });
    run.finish({ status: "completed", costUsd: 0.02, report: "# Clueless review\n" });
    history.close();

    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT status, debug, changed_files, report FROM runs").get()).toEqual({
      status: "completed",
      debug: 1,
      changed_files: 1,
      report: "# Clueless review\n",
    });
    expect(db.query("SELECT COUNT(*) AS count FROM prompts").get()).toEqual({ count: 3 });
    expect(db.query("SELECT cost_usd, error FROM sessions WHERE name = 'alternatives'").get()).toEqual({
      cost_usd: null,
      error: "timed out after 900s",
    });
    expect(db.query("SELECT name, session_id FROM sessions WHERE session_id IS NOT NULL").all()).toEqual([
      { name: "contracts", session_id: "2f1c9a4e-session" },
    ]);
    expect(db.query("SELECT reviewer_id FROM findings").get()).toEqual({ reviewer_id: "97" });
    expect(db.query("SELECT source_finding_ids FROM finding_groups").get()).toEqual({
      source_finding_ids: '["97-1"]',
    });
    db.close();
  });

  test("upgrades a version 1 history to the current version and keeps its runs", async () => {
    const history = History.open(path);
    const run = await history.startRun({ prepared, model: "claude-haiku-5-5", debug: false });
    history.close();
    const old = new Database(path);
    old.run("ALTER TABLE runs DROP COLUMN synthesis");
    old.run("DROP TABLE labels");
    old.run("DROP INDEX index_runs_on_name");
    old.run("ALTER TABLE runs DROP COLUMN name");
    old.run("ALTER TABLE runs DROP COLUMN clueless_version");
    old.run("ALTER TABLE runs DROP COLUMN only_reviewers");
    old.run("ALTER TABLE sessions DROP COLUMN session_id");
    old.run("PRAGMA user_version = 1");
    old.close();

    const upgraded = History.open(path);
    const { db } = upgraded as unknown as { db: Database };
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 6 });
    expect(db.query("SELECT COUNT(*) AS count FROM labels").get()).toEqual({ count: 0 });
    expect(db.query("SELECT id, synthesis FROM runs").all()).toEqual([{ id: run.id, synthesis: null }]);
    const { name } = db.query("SELECT name FROM runs").get() as { name: string };
    expect(name).toMatch(RUN_NAME_PATTERN);
    upgraded.close();
  });

  test("stores the synthesis with the finished run", async () => {
    const history = History.open(path);
    const run = await history.startRun({ prepared, model: "claude-haiku-5-5", debug: false });
    const synthesis = { items: [], error: "timed out" };
    run.finish({ status: "completed", synthesis, costUsd: 0.1 });
    const { db } = history as unknown as { db: Database };
    expect(db.query("SELECT synthesis FROM runs").get()).toEqual({ synthesis: JSON.stringify(synthesis) });
    history.close();
  });

  test("opens an existing history without recreating it", async () => {
    const first = History.open(path);
    (await first.startRun({ prepared, model: "claude-opus-5-5", debug: false })).finish({
      status: "interrupted",
      costUsd: 0,
    });
    first.close();

    const second = History.open(path);
    await second.startRun({ prepared, model: "claude-opus-5-5", debug: false });
    second.close();

    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT status FROM runs ORDER BY rowid").all()).toEqual([
      { status: "interrupted" },
      { status: "running" },
    ]);
    db.close();
  });
});

describe("History.findIntent", () => {
  const brief = {
    outcome: "Admins can rotate SSO certificates.",
    requirements: [],
    authorDesign: [],
    otherGoals: [],
    assumptions: [],
    reach: { level: "fix" as const, reason: "Changes one setting." },
    userSupplied: false,
  };
  const key = { systemPrompt: "intent system", prompt: "intent request", model: "claude-haiku-5-5" };

  async function recordIntentRun(history: History, error?: string) {
    const run = await history.startRun({ prepared, model: key.model, debug: false });
    run.recordSession({ ...session("intent", key.systemPrompt), prompt: key.prompt, error });
    run.finish({ status: "completed", intent: brief, costUsd: 0.01 });
    return run.name;
  }

  test("returns the brief of a run whose intent session used the same prompts and model", async () => {
    const history = History.open(path);
    const runName = await recordIntentRun(history);
    expect(history.findIntent(key)).toEqual({ ...brief, reusedFromRun: runName });
    history.close();
  });

  test("ignores a different prompt, a different model, and a failed intent session", async () => {
    const history = History.open(path);
    await recordIntentRun(history, "timed out");
    expect(history.findIntent(key)).toBeUndefined();
    await recordIntentRun(history);
    expect(history.findIntent({ ...key, prompt: "another commit" })).toBeUndefined();
    expect(history.findIntent({ ...key, model: "claude-opus-5-5" })).toBeUndefined();
    history.close();
  });
});

describe("labels", () => {
  function group(id: string, summary: string) {
    return {
      id,
      level: "code" as const,
      priority: "medium" as const,
      summary,
      sourceFindingIds: ["97-1"],
      decision: "A decision.",
      evidence: ["Evidence."],
      consequence: "A cost.",
      tradeoff: "A tradeoff.",
      remedies: ["A remedy."],
      contradictions: [],
    };
  }

  async function runWithGroups(history: History) {
    const run = await history.startRun({ prepared, model: "claude-haiku-5-5", debug: false });
    run.recordFindings({
      reviewerResults: [{ reviewerId: "97", status: "completed", findings: [finding] }],
      compile: { compiled: { groups: [group("G1", "First."), group("G2", "Second.")] } },
    });
    return run.id;
  }

  test("labels a finding by its report number and replaces an earlier label", async () => {
    const history = History.open(path);
    const runId = await runWithGroups(history);
    expect(history.resolveRun(runId.slice(0, 8)).id).toBe(runId);
    const { name } = history.resolveRun(runId);
    expect(name).toMatch(RUN_NAME_PATTERN);
    expect(history.resolveRun(name).id).toBe(runId);
    history.label(runId, 2, "invalid", "The flag is internal already.");
    history.label(runId, 2, "overstated");
    history.label(runId, 1, "intentional", "Deferred on purpose.");
    expect(history.labelledGroups(runId)).toEqual([
      { number: 1, priority: "medium", summary: "First.", verdict: "intentional", note: "Deferred on purpose." },
      { number: 2, priority: "medium", summary: "Second.", verdict: "overstated" },
    ]);
    history.close();
  });

  test("lists decisions labelled intentional on the same branch, once each, latest first", async () => {
    const history = History.open(path);
    const first = await runWithGroups(history);
    const second = await runWithGroups(history);
    history.label(first, 1, "intentional", "Deferred on purpose.");
    history.label(first, 2, "real");
    history.label(second, 1, "intentional", "Still deferred.");
    expect(history.intentionalDecisions("/repo", "feature")).toEqual([
      { runName: history.resolveRun(second).name, summary: "First.", decision: "A decision.", note: "Still deferred." },
    ]);
    expect(history.intentionalDecisions("/repo", "other-branch")).toEqual([]);
    expect(history.intentionalDecisions("/elsewhere", "feature")).toEqual([]);
    history.close();
  });

  test("rejects a finding number the run does not have, and an unknown run", async () => {
    const history = History.open(path);
    const runId = await runWithGroups(history);
    expect(() => history.label(runId, 3, "real")).toThrow("Choose a number from 1 to 2");
    expect(() => history.resolveRun("zzzz")).toThrow("No run is named zzzz");
    history.close();
  });
});

describe("shared feedback state", () => {
  function group(id: string, summary: string) {
    return {
      id,
      level: "code" as const,
      priority: "high" as const,
      summary,
      sourceFindingIds: ["97-1"],
      decision: "A decision.",
      evidence: ["Evidence."],
      consequence: "A cost.",
      tradeoff: "A tradeoff.",
      remedies: ["A remedy."],
      contradictions: [],
    };
  }

  async function labelledRun(history: History) {
    const run = await history.startRun({ prepared, model: "claude-haiku-5-5", debug: false, only: ["generalists"] });
    run.recordFindings({
      reviewerResults: [{ reviewerId: "97", status: "completed", findings: [finding] }],
      compile: { compiled: { groups: [group("G1", "First."), group("G2", "Second.")] } },
    });
    history.label(run.id, 2, "real", "Checked.");
    return run.id;
  }

  test("lists runs with labels not yet shared, and builds their records", async () => {
    const history = History.open(path);
    const runId = await labelledRun(history);
    expect(history.unsharedRuns()).toMatchObject([{ id: runId, newLabels: 1 }]);
    const source = history.feedbackSource(runId);
    expect(source.only).toEqual(["generalists"]);
    expect(source.findings).toEqual([
      {
        number: 2,
        priority: "high",
        summary: "Second.",
        raisedBy: ["97"],
        locations: ["src/cache.ts:10-42"],
        verdict: "real",
        note: "Checked.",
      },
    ]);
    history.close();
  });

  test("a shared label stays shared until its verdict or note changes", async () => {
    const history = History.open(path);
    const runId = await labelledRun(history);
    history.markPosted(runId, [2], "https://github.com/scmmishra/clueless/issues/1#issuecomment-1");
    expect(history.unsharedRuns()).toEqual([]);
    history.label(runId, 2, "real", "Checked.");
    expect(history.unsharedRuns()).toEqual([]);
    history.label(runId, 2, "overstated", "Checked.");
    expect(history.unsharedRuns()).toMatchObject([{ id: runId, newLabels: 1 }]);
    expect(history.feedbackSource(runId).findings.map((entry) => entry.verdict)).toEqual(["overstated"]);
    history.close();
  });
});
