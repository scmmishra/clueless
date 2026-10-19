import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionStats } from "./agent.ts";
import { BUILD_INFO } from "./build-info.ts";
import { git, GitError } from "./git.ts";
import type { CompileResult } from "./pipeline/compile.ts";
import { collectFindings } from "./pipeline/compile.ts";
import { INTENT_SESSION } from "./pipeline/intent.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";
import type { ReviewerResult } from "./pipeline/reviewers.ts";
import type { SynthesisResult } from "./pipeline/synthesis.ts";
import { IntentBriefSchema, type IntentBrief } from "./schema.ts";

// Every run is recorded here, so reviewers and prompts can be compared across runs and Clueless versions.
export const HISTORY_PATH = join(homedir(), ".clueless", "history.sqlite");

const CLUELESS_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCHEMA_VERSION = 2;
// Upgrades an older database. Key n moves a database from version n - 1 to version n.
const MIGRATIONS: Record<number, string> = {
  2: "ALTER TABLE runs ADD COLUMN synthesis TEXT",
};
// Other Clueless processes may write at the same time. A write waits this long for their lock.
export const BUSY_TIMEOUT_MS = 5000;

// Prompts repeat across runs, so sessions reference them by hash and each text is stored once.
const SCHEMA = `
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  error TEXT,
  clueless_commit TEXT,
  clueless_dirty INTEGER,
  repo_path TEXT NOT NULL,
  current_branch TEXT NOT NULL,
  current_commit TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  merge_base TEXT NOT NULL,
  changed_files INTEGER NOT NULL,
  commits INTEGER NOT NULL,
  model TEXT NOT NULL,
  debug INTEGER NOT NULL,
  user_intent TEXT,
  intent TEXT,
  cost_usd REAL,
  report TEXT,
  synthesis TEXT
);
CREATE TABLE prompts (
  hash TEXT PRIMARY KEY,
  text TEXT NOT NULL
);
CREATE TABLE sessions (
  run_id TEXT NOT NULL REFERENCES runs(id),
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT,
  system_prompt_hash TEXT NOT NULL REFERENCES prompts(hash),
  prompt_hash TEXT NOT NULL REFERENCES prompts(hash),
  duration_ms INTEGER NOT NULL,
  turns INTEGER,
  cost_usd REAL,
  model_usage TEXT,
  error TEXT,
  PRIMARY KEY (run_id, name)
);
CREATE TABLE findings (
  run_id TEXT NOT NULL REFERENCES runs(id),
  id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  level TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (run_id, id)
);
CREATE TABLE finding_groups (
  run_id TEXT NOT NULL REFERENCES runs(id),
  id TEXT NOT NULL,
  level TEXT NOT NULL,
  priority TEXT NOT NULL,
  summary TEXT NOT NULL,
  source_finding_ids TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (run_id, id)
);
`;

export type RunStatus = "completed" | "failed" | "interrupted";

export type RunStart = {
  prepared: PreparedReview;
  model: string;
  debug: boolean;
  userIntent?: string;
};

export type RunEnd = {
  status: RunStatus;
  error?: string;
  intent?: IntentBrief;
  synthesis?: SynthesisResult;
  costUsd: number;
  report?: string;
};

export type IntentKey = {
  systemPrompt: string;
  prompt: string;
  model: string;
};

export type FindingsRecord = {
  reviewerResults: readonly ReviewerResult[];
  compile: CompileResult;
};

type CluelessVersion = { commit: string | null; dirty: boolean | null };

function hashText(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

// The commit Clueless was built from, or the commit of the checkout it runs from. Null when neither is known.
async function cluelessVersion(): Promise<CluelessVersion> {
  if (BUILD_INFO) return BUILD_INFO;
  try {
    const commit = (await git(CLUELESS_ROOT, ["rev-parse", "HEAD"])).trim();
    const changes = await git(CLUELESS_ROOT, ["status", "--porcelain", "--untracked-files=no"]);
    return { commit, dirty: changes.trim().length > 0 };
  } catch (error) {
    if (error instanceof GitError) return { commit: null, dirty: null };
    throw error;
  }
}

export class History {
  private constructor(private readonly db: Database) {}

  static open(path: string = HISTORY_PATH): History {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path, { create: true, strict: true });
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA foreign_keys = ON");
    const readVersion = () =>
      (db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? { user_version: 0 }).user_version;
    if (readVersion() > SCHEMA_VERSION) {
      db.close();
      throw new Error(`${path} has schema version ${readVersion()}, newer than this Clueless supports (${SCHEMA_VERSION}).`);
    }
    // Immediate, and the version is read again inside, so two runs that open the database at once migrate it only once.
    db.transaction(() => {
      const version = readVersion();
      if (version === 0) db.run(SCHEMA);
      for (let next = version + 1; version > 0 && next <= SCHEMA_VERSION; next++) {
        const migration = MIGRATIONS[next];
        if (!migration) throw new Error(`No migration to schema version ${next}.`);
        db.run(migration);
      }
      if (version !== SCHEMA_VERSION) db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }).immediate();
    return new History(db);
  }

  async startRun(start: RunStart): Promise<RunLog> {
    const { refs } = start.prepared;
    const version = await cluelessVersion();
    const id = crypto.randomUUID();
    this.db
      .query(
        `INSERT INTO runs (id, started_at, status, clueless_commit, clueless_dirty, repo_path, current_branch,
           current_commit, base_branch, base_commit, merge_base, changed_files, commits, model, debug, user_intent)
         VALUES ($id, $startedAt, 'running', $cluelessCommit, $cluelessDirty, $repoPath, $currentBranch,
           $currentCommit, $baseBranch, $baseCommit, $mergeBase, $changedFiles, $commits, $model, $debug, $userIntent)`,
      )
      .run({
        id,
        startedAt: new Date().toISOString(),
        cluelessCommit: version.commit,
        cluelessDirty: version.dirty,
        repoPath: start.prepared.repoPath,
        currentBranch: refs.currentBranch,
        currentCommit: refs.currentCommit,
        baseBranch: refs.baseBranch,
        baseCommit: refs.baseCommit,
        mergeBase: refs.mergeBase,
        changedFiles: start.prepared.changedFiles.length,
        commits: start.prepared.commits.length,
        model: start.model,
        debug: start.debug,
        userIntent: start.userIntent ?? null,
      });
    return new RunLog(this.db, id);
  }

  // The brief from the latest run whose intent session succeeded with these prompts on this model.
  findIntent(key: IntentKey): IntentBrief | undefined {
    const row = this.db
      .query<{ id: string; intent: string }, Record<string, string>>(
        `SELECT runs.id, runs.intent FROM sessions JOIN runs ON runs.id = sessions.run_id
         WHERE sessions.name = $name AND sessions.model = $model AND sessions.error IS NULL
           AND sessions.system_prompt_hash = $systemPromptHash AND sessions.prompt_hash = $promptHash
           AND runs.intent IS NOT NULL
         ORDER BY runs.started_at DESC LIMIT 1`,
      )
      .get({
        name: INTENT_SESSION,
        model: key.model,
        systemPromptHash: hashText(key.systemPrompt),
        promptHash: hashText(key.prompt),
      });
    if (!row) return undefined;
    const stored = JSON.parse(row.intent) as IntentBrief;
    if (!IntentBriefSchema.safeParse(stored).success) return undefined;
    return { ...stored, reusedFromRun: row.id };
  }

  close(): void {
    this.db.close();
  }
}

// Writes one run's records. Every write is synchronous, so a signal handler can still mark the run.
export class RunLog {
  constructor(
    private readonly db: Database,
    readonly id: string,
  ) {}

  recordSession(stats: SessionStats): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO sessions (run_id, name, model, effort, system_prompt_hash, prompt_hash, duration_ms, turns,
             cost_usd, model_usage, error)
           VALUES ($runId, $name, $model, $effort, $systemPromptHash, $promptHash, $durationMs, $turns,
             $costUsd, $modelUsage, $error)`,
        )
        .run({
          runId: this.id,
          name: stats.name,
          model: stats.model,
          effort: stats.effort ?? null,
          systemPromptHash: this.storePrompt(stats.systemPrompt),
          promptHash: this.storePrompt(stats.prompt),
          durationMs: stats.durationMs,
          turns: stats.usage?.turns ?? null,
          costUsd: stats.usage?.costUsd ?? null,
          modelUsage: json(stats.usage?.modelUsage),
          error: stats.error ?? null,
        });
    })();
  }

  recordFindings(record: FindingsRecord): void {
    const insertFinding = this.db.query(
      `INSERT INTO findings (run_id, id, reviewer_id, level, data)
       VALUES ($runId, $id, $reviewerId, $level, $data)`,
    );
    const insertGroup = this.db.query(
      `INSERT INTO finding_groups (run_id, id, level, priority, summary, source_finding_ids, data)
       VALUES ($runId, $id, $level, $priority, $summary, $sourceFindingIds, $data)`,
    );
    this.db.transaction(() => {
      for (const finding of collectFindings(record.reviewerResults)) {
        insertFinding.run({
          runId: this.id,
          id: finding.id,
          reviewerId: finding.reviewerId,
          level: finding.level,
          data: JSON.stringify(finding),
        });
      }
      for (const group of record.compile.compiled.groups) {
        insertGroup.run({
          runId: this.id,
          id: group.id,
          level: group.level,
          priority: group.priority,
          summary: group.summary,
          sourceFindingIds: JSON.stringify(group.sourceFindingIds),
          data: JSON.stringify(group),
        });
      }
    })();
  }

  finish(end: RunEnd): void {
    this.db
      .query(
        `UPDATE runs SET finished_at = $finishedAt, status = $status, error = $error, intent = $intent,
           cost_usd = $costUsd, report = $report, synthesis = $synthesis
         WHERE id = $id`,
      )
      .run({
        id: this.id,
        finishedAt: new Date().toISOString(),
        status: end.status,
        error: end.error ?? null,
        intent: json(end.intent),
        costUsd: end.costUsd,
        report: end.report ?? null,
        synthesis: json(end.synthesis),
      });
  }

  private storePrompt(text: string): string {
    const hash = hashText(text);
    this.db.query("INSERT OR IGNORE INTO prompts (hash, text) VALUES ($hash, $text)").run({ hash, text });
    return hash;
  }
}
