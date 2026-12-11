import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionStats } from "./agent.ts";
import { BUILD_INFO } from "./build-info.ts";
import { generateRunName } from "./run-name.ts";
import { git, GitError } from "./git.ts";
import type { CompileResult } from "./pipeline/compile.ts";
import { collectFindings } from "./pipeline/compile.ts";
import { INTENT_SESSION } from "./pipeline/intent.ts";
import { PLAN_SESSION } from "./pipeline/plan.ts";
import type { PreparedReview } from "./pipeline/prepare.ts";
import type { ReviewerResult } from "./pipeline/reviewers.ts";
import type { SynthesisResult } from "./pipeline/synthesis.ts";
import packageJson from "../package.json" with { type: "json" };
import {
  IntentBriefSchema,
  ReviewPlanModelSchema,
  type CompiledGroup,
  type Finding,
  type IntentBrief,
  type ReviewPlan,
  type VerifiedGroup,
} from "./schema.ts";

// Every run is recorded here, so reviewers and prompts can be compared across runs and Clueless versions.
export const HISTORY_PATH = join(homedir(), ".clueless", "history.sqlite");

const CLUELESS_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCHEMA_VERSION = 7;
// Upgrades an older database. Key n moves a database from version n - 1 to version n.
const MIGRATIONS: Record<number, (db: Database) => void> = {
  2: (db) => db.run("ALTER TABLE runs ADD COLUMN synthesis TEXT"),
  3: (db) =>
    db.run(`CREATE TABLE labels (
  run_id TEXT NOT NULL REFERENCES runs(id),
  group_number INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  note TEXT,
  labelled_at TEXT NOT NULL,
  PRIMARY KEY (run_id, group_number)
)`),
  // Existing runs get names in the order they started.
  4: (db) => {
    db.run("ALTER TABLE runs ADD COLUMN name TEXT");
    const ids = db.query<{ id: string }, []>("SELECT id FROM runs ORDER BY started_at").all();
    const update = db.query("UPDATE runs SET name = $name WHERE id = $id");
    const used = new Set<string>();
    for (const { id } of ids) {
      let name = generateRunName();
      while (used.has(name)) name = generateRunName();
      used.add(name);
      update.run({ name, id });
    }
    db.run(RUN_NAME_INDEX);
  },
  // Feedback records the Clueless version and --only list of a run, and which labels were shared.
  5: (db) => {
    db.run("ALTER TABLE runs ADD COLUMN clueless_version TEXT");
    db.run("ALTER TABLE runs ADD COLUMN only_reviewers TEXT");
    db.run("ALTER TABLE labels ADD COLUMN posted_at TEXT");
    db.run("ALTER TABLE labels ADD COLUMN posted_url TEXT");
  },
  // With --keep-sessions, the session ID finds the transcript of what a reviewer read.
  6: (db) => db.run("ALTER TABLE sessions ADD COLUMN session_id TEXT"),
  // v2 runs store their plan, and every verified group with the verifier's verdict, including the ones the report hides.
  7: (db) => {
    db.run("ALTER TABLE runs ADD COLUMN plan TEXT");
    db.run("ALTER TABLE finding_groups ADD COLUMN verdict TEXT");
    db.run("ALTER TABLE finding_groups ADD COLUMN drop_reason TEXT");
    db.run("ALTER TABLE finding_groups ADD COLUMN verification_note TEXT");
    db.run("ALTER TABLE finding_groups ADD COLUMN shown INTEGER");
  },
};

const RUN_NAME_INDEX = "CREATE UNIQUE INDEX index_runs_on_name ON runs (name)";
// A new run draws another name when its first one is taken.
const NAME_ATTEMPTS = 5;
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
  synthesis TEXT,
  name TEXT,
  clueless_version TEXT,
  only_reviewers TEXT,
  plan TEXT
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
  session_id TEXT,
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
  verdict TEXT,
  drop_reason TEXT,
  verification_note TEXT,
  -- 0 when the verifier dropped the group or the report hid it. NULL on runs before v2, whose groups were all shown.
  shown INTEGER,
  PRIMARY KEY (run_id, id)
);
-- A person's verdict on a finding, by its number in the report, so runs can be scored later.
CREATE TABLE labels (
  run_id TEXT NOT NULL REFERENCES runs(id),
  group_number INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  note TEXT,
  labelled_at TEXT NOT NULL,
  posted_at TEXT,
  posted_url TEXT,
  PRIMARY KEY (run_id, group_number)
);
`;

export type RunStatus = "completed" | "failed" | "interrupted";

export type ResolvedRun = { id: string; name: string; branch: string; startedAt: string };

export const VERDICTS = ["real", "invalid", "overstated", "intentional"] as const;
export type Verdict = (typeof VERDICTS)[number];

// A compiled group as the report numbers it, with its label if it has one.
export type LabelledGroup = {
  number: number;
  priority: string;
  summary: string;
  verdict?: Verdict;
  note?: string;
};

export type RunStart = {
  prepared: PreparedReview;
  model: string;
  debug: boolean;
  userIntent?: string;
  // The reviewer ids of an --only run.
  only?: readonly string[];
};

// A run with labels that have not been shared with `clueless feedback`.
export type UnsharedRun = { id: string; name: string; branch: string; startedAt: string; newLabels: number };

// The stored facts about a run that a feedback record needs, with its unshared labelled findings.
export type FeedbackSource = {
  id: string;
  name: string;
  repoPath: string;
  branch: string;
  commit: string;
  mergeBase: string;
  cluelessVersion: string;
  only: string[];
  model?: string;
  effort?: string;
  intent?: IntentBrief;
  report?: string;
  findings: FeedbackFinding[];
};

export type FeedbackFinding = {
  number: number;
  priority: string;
  summary: string;
  raisedBy: string[];
  locations: string[];
  verdict: Verdict;
  note?: string;
};

export type RunEnd = {
  status: RunStatus;
  error?: string;
  intent?: IntentBrief;
  plan?: ReviewPlan;
  synthesis?: SynthesisResult;
  costUsd: number;
  report?: string;
};

export type IntentKey = {
  systemPrompt: string;
  prompt: string;
  model: string;
};

export type PlanKey = {
  systemPrompt: string;
  prompt: string;
  model: string;
};

export type FindingsRecord = {
  reviewerResults: readonly ReviewerResult[];
  compile: CompileResult;
};

// Every verified group, shown or not, so dropped groups stay available for auditing.
export type VerifiedFindingsRecord = {
  findings: readonly Finding[];
  groups: readonly VerifiedGroup[];
};

type CluelessVersion = { commit: string | null; dirty: boolean | null };

function hashText(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

// Runs before v2 stored only the groups the report showed, with shown left NULL.
function shownGroup(table: string): string {
  return `COALESCE(${table}.shown, 1) = 1`;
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
      if (version === 0) {
        db.run(SCHEMA);
        db.run(RUN_NAME_INDEX);
      }
      for (let next = version + 1; version > 0 && next <= SCHEMA_VERSION; next++) {
        const migration = MIGRATIONS[next];
        if (!migration) throw new Error(`No migration to schema version ${next}.`);
        migration(db);
      }
      if (version !== SCHEMA_VERSION) db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }).immediate();
    return new History(db);
  }

  async startRun(start: RunStart): Promise<RunLog> {
    const { refs } = start.prepared;
    const version = await cluelessVersion();
    const id = crypto.randomUUID();
    const name = this.unusedName();
    this.db
      .query(
        `INSERT INTO runs (id, name, started_at, status, clueless_commit, clueless_dirty, clueless_version, only_reviewers,
           repo_path, current_branch, current_commit, base_branch, base_commit, merge_base, changed_files, commits, model,
           debug, user_intent)
         VALUES ($id, $name, $startedAt, 'running', $cluelessCommit, $cluelessDirty, $cluelessVersion, $onlyReviewers,
           $repoPath, $currentBranch, $currentCommit, $baseBranch, $baseCommit, $mergeBase, $changedFiles, $commits, $model,
           $debug, $userIntent)`,
      )
      .run({
        id,
        name,
        startedAt: new Date().toISOString(),
        cluelessCommit: version.commit,
        cluelessDirty: version.dirty,
        cluelessVersion: packageJson.version,
        onlyReviewers: json(start.only),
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
    return new RunLog(this.db, id, name);
  }

  private unusedName(): string {
    const taken = this.db.query<{ found: number }, { name: string }>("SELECT 1 AS found FROM runs WHERE name = $name");
    for (let attempt = 0; attempt < NAME_ATTEMPTS; attempt++) {
      const name = generateRunName();
      if (!taken.get({ name })) return name;
    }
    throw new Error("Could not find an unused run name.");
  }

  // The brief from the latest run whose intent session succeeded with these prompts on this model.
  // The run with this name, or the one run whose UUID starts with this prefix. Throws when none or several match.
  resolveRun(nameOrPrefix: string): ResolvedRun {
    const rows = this.db
      .query<ResolvedRun, { key: string }>(
        `SELECT id, name, current_branch AS branch, started_at AS startedAt FROM runs
         WHERE name = $key OR id LIKE $key || '%' LIMIT 2`,
      )
      .all({ key: nameOrPrefix });
    if (rows.length === 0) throw new Error(`No run is named ${nameOrPrefix}, and no run id starts with it.`);
    if (rows.length > 1) throw new Error(`Several run ids start with ${nameOrPrefix}. Give the run name instead.`);
    return rows[0] as ResolvedRun;
  }

  // Groups are stored in report order, so the rowid order of the shown groups gives the number the report shows.
  labelledGroups(runId: string): LabelledGroup[] {
    return this.db
      .query<{ priority: string; summary: string; verdict: Verdict | null; note: string | null }, { runId: string }>(
        `SELECT g.priority, g.summary, l.verdict, l.note FROM finding_groups g
         LEFT JOIN labels l ON l.run_id = g.run_id
           AND l.group_number = (SELECT COUNT(*) FROM finding_groups e
             WHERE e.run_id = g.run_id AND ${shownGroup("e")} AND e.rowid <= g.rowid)
         WHERE g.run_id = $runId AND ${shownGroup("g")} ORDER BY g.rowid`,
      )
      .all({ runId })
      .map((row, index) => ({
        number: index + 1,
        priority: row.priority,
        summary: row.summary,
        ...(row.verdict ? { verdict: row.verdict } : {}),
        ...(row.note ? { note: row.note } : {}),
      }));
  }

  label(runId: string, groupNumber: number, verdict: Verdict, note?: string): void {
    const count = this.labelledGroups(runId).length;
    if (groupNumber < 1 || groupNumber > count) {
      throw new Error(`Run has ${count} findings. Choose a number from 1 to ${count}.`);
    }
    this.db
      .query(
        `INSERT INTO labels (run_id, group_number, verdict, note, labelled_at)
         VALUES ($runId, $groupNumber, $verdict, $note, $labelledAt)
         ON CONFLICT (run_id, group_number) DO UPDATE SET verdict = excluded.verdict, note = excluded.note,
           labelled_at = excluded.labelled_at,
           -- A changed verdict or note has not been shared yet.
           posted_at = CASE WHEN labels.verdict = excluded.verdict AND labels.note IS excluded.note
             THEN labels.posted_at ELSE NULL END,
           posted_url = CASE WHEN labels.verdict = excluded.verdict AND labels.note IS excluded.note
             THEN labels.posted_url ELSE NULL END`,
      )
      .run({ runId, groupNumber, verdict, note: note ?? null, labelledAt: new Date().toISOString() });
  }

  // Newest first.
  unsharedRuns(): UnsharedRun[] {
    return this.db
      .query<UnsharedRun, []>(
        `SELECT runs.id, runs.name, runs.current_branch AS branch, runs.started_at AS startedAt,
           COUNT(*) AS newLabels
         FROM labels JOIN runs ON runs.id = labels.run_id
         WHERE labels.posted_at IS NULL
         GROUP BY runs.id ORDER BY runs.started_at DESC`,
      )
      .all();
  }

  // Only the labels not shared yet go into the findings.
  feedbackSource(runId: string): FeedbackSource {
    const run = this.db
      .query<Record<string, string | number | null>, { runId: string }>("SELECT * FROM runs WHERE id = $runId")
      .get({ runId });
    if (!run) throw new Error(`No run ${runId}.`);
    const reviewer = this.db
      .query<{ model: string; effort: string | null }, { runId: string }>(
        `SELECT model, effort FROM sessions WHERE run_id = $runId
           AND name NOT IN ('plan', 'intent', 'compile', 'dedupe', 'synthesis') AND name NOT LIKE 'verify-%'
           -- v1 expert sessions are named expert:design. v2 slice lenses are named slice:id:lens.
           AND (name NOT LIKE '%:%' OR name LIKE 'slice:%') LIMIT 1`,
      )
      .get({ runId });
    const findings = new Map(
      this.db
        .query<{ id: string; data: string }, { runId: string }>("SELECT id, data FROM findings WHERE run_id = $runId")
        .all({ runId })
        .map((row) => [row.id, JSON.parse(row.data) as Finding]),
    );
    const groups = this.db
      .query<{ data: string }, { runId: string }>(
        `SELECT data FROM finding_groups WHERE run_id = $runId AND ${shownGroup("finding_groups")} ORDER BY rowid`,
      )
      .all({ runId })
      .map((row) => JSON.parse(row.data) as CompiledGroup);
    const labels = this.db
      .query<{ number: number; verdict: Verdict; note: string | null }, { runId: string }>(
        `SELECT group_number AS number, verdict, note FROM labels
         WHERE run_id = $runId AND posted_at IS NULL ORDER BY group_number`,
      )
      .all({ runId });
    const commit = String(run.clueless_commit ?? "unknown").slice(0, 7);
    return {
      id: runId,
      name: String(run.name),
      repoPath: String(run.repo_path),
      branch: String(run.current_branch),
      commit: String(run.current_commit),
      mergeBase: String(run.merge_base),
      cluelessVersion: run.clueless_version ? String(run.clueless_version) : `${commit}${run.clueless_dirty ? "-dirty" : ""}`,
      only: run.only_reviewers ? (JSON.parse(String(run.only_reviewers)) as string[]) : [],
      ...(reviewer ? { model: reviewer.model, ...(reviewer.effort ? { effort: reviewer.effort } : {}) } : {}),
      ...(run.intent ? { intent: JSON.parse(String(run.intent)) as IntentBrief } : {}),
      ...(run.report ? { report: String(run.report) } : {}),
      findings: labels.flatMap((label) => {
        const group = groups[label.number - 1];
        if (!group) return [];
        const sources = group.sourceFindingIds.flatMap((id) => findings.get(id) ?? []);
        return [
          {
            number: label.number,
            priority: group.priority,
            summary: group.summary,
            raisedBy: [...new Set(sources.map((finding) => finding.reviewerId))],
            locations: [...new Set(sources.map((finding) => `${finding.file}:${finding.lines.start}-${finding.lines.end}`))],
            verdict: label.verdict,
            ...(label.note ? { note: label.note } : {}),
          },
        ];
      }),
    };
  }

  markPosted(runId: string, groupNumbers: readonly number[], url: string): void {
    const update = this.db.query(
      "UPDATE labels SET posted_at = $postedAt, posted_url = $url WHERE run_id = $runId AND group_number = $number",
    );
    const postedAt = new Date().toISOString();
    this.db.transaction(() => {
      for (const number of groupNumbers) update.run({ postedAt, url, runId, number });
    })();
  }

  findIntent(key: IntentKey): IntentBrief | undefined {
    const row = this.db
      .query<{ id: string; name: string | null; intent: string }, Record<string, string>>(
        `SELECT runs.id, runs.name, runs.intent FROM sessions JOIN runs ON runs.id = sessions.run_id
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
    return { ...stored, reusedFromRun: row.name ?? row.id };
  }

  // The plan from the latest run whose plan session succeeded with these prompts on this model.
  findPlan(key: PlanKey): ReviewPlan | undefined {
    const row = this.db
      .query<{ id: string; name: string | null; plan: string }, Record<string, string>>(
        `SELECT runs.id, runs.name, runs.plan FROM sessions JOIN runs ON runs.id = sessions.run_id
         WHERE sessions.name = $name AND sessions.model = $model AND sessions.error IS NULL
           AND sessions.system_prompt_hash = $systemPromptHash AND sessions.prompt_hash = $promptHash
           AND runs.plan IS NOT NULL
         ORDER BY runs.started_at DESC LIMIT 1`,
      )
      .get({
        name: PLAN_SESSION,
        model: key.model,
        systemPromptHash: hashText(key.systemPrompt),
        promptHash: hashText(key.prompt),
      });
    if (!row) return undefined;
    const stored = JSON.parse(row.plan) as ReviewPlan;
    if (!ReviewPlanModelSchema.safeParse(stored).success) return undefined;
    return { ...stored, reusedFromRun: row.name ?? row.id };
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
    // A readable name, such as brave-otter-k7m, for the report and for `clueless label`.
    readonly name: string,
  ) {}

  recordSession(stats: SessionStats): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO sessions (run_id, name, model, effort, system_prompt_hash, prompt_hash, duration_ms, turns,
             cost_usd, model_usage, error, session_id)
           VALUES ($runId, $name, $model, $effort, $systemPromptHash, $promptHash, $durationMs, $turns,
             $costUsd, $modelUsage, $error, $sessionId)`,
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
          sessionId: stats.sessionId ?? null,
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

  // Groups go in report order, so the shown ones keep the numbers the report gives them.
  recordVerifiedFindings(record: VerifiedFindingsRecord): void {
    const insertFinding = this.db.query(
      `INSERT INTO findings (run_id, id, reviewer_id, level, data)
       VALUES ($runId, $id, $reviewerId, $level, $data)`,
    );
    const insertGroup = this.db.query(
      `INSERT INTO finding_groups (run_id, id, level, priority, summary, source_finding_ids, data,
         verdict, drop_reason, verification_note, shown)
       VALUES ($runId, $id, $level, $priority, $summary, $sourceFindingIds, $data,
         $verdict, $dropReason, $verificationNote, $shown)`,
    );
    this.db.transaction(() => {
      for (const finding of record.findings) {
        insertFinding.run({
          runId: this.id,
          id: finding.id,
          reviewerId: finding.reviewerId,
          level: finding.level,
          data: JSON.stringify(finding),
        });
      }
      for (const group of record.groups) {
        insertGroup.run({
          runId: this.id,
          id: group.id,
          level: group.level,
          priority: group.priority,
          summary: group.summary,
          sourceFindingIds: JSON.stringify(group.sourceFindingIds),
          data: JSON.stringify(group),
          verdict: group.verdict,
          dropReason: group.dropReason ?? null,
          verificationNote: group.verificationNote,
          shown: group.shown ? 1 : 0,
        });
      }
    })();
  }

  finish(end: RunEnd): void {
    this.db
      .query(
        `UPDATE runs SET finished_at = $finishedAt, status = $status, error = $error, intent = $intent, plan = $plan,
           cost_usd = $costUsd, report = $report, synthesis = $synthesis
         WHERE id = $id`,
      )
      .run({
        id: this.id,
        finishedAt: new Date().toISOString(),
        status: end.status,
        error: end.error ?? null,
        intent: json(end.intent),
        plan: json(end.plan),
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
