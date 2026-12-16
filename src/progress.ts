import { stripVTControlCharacters, styleText } from "node:util";
import { intro, log, outro, spinner, type SpinnerResult } from "@clack/prompts";
import { logUpdateStderr } from "log-update";
import type { ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { SessionStats } from "./agent.ts";
import { plural } from "./format.ts";

type Style = Parameters<typeof styleText>[0];

const MAX_ERROR_LENGTH = 100;
const SPINNER_FRAMES = ["◒", "◐", "◓", "◑"];
const FRAME_INTERVAL_MS = 120;

// Every row uses these columns: label, count, unit, detail and time. A board's task rows leave the label empty, so
// their counts sit under the stage counts and one column of numbers runs down the view.
const LABEL_WIDTH = 14;
const COUNT_WIDTH = 4;
const COUNT_GAP = "  ";
const UNIT_WIDTH = 12;
const DETAIL_WIDTH = 38;
const TIME_WIDTH = 7;

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

// The cost of one session that returned a result.
export type SessionCost = {
  name: string;
  turns: number;
  tokens: number;
  costUsd: number;
};

// Cache reads resend the same prompt prefix on every turn, so they are left out.
export function countTokens(modelUsage: Record<string, ModelUsage>): number {
  return Object.values(modelUsage).reduce(
    (sum, usage) => sum + usage.inputTokens + usage.cacheCreationInputTokens + usage.outputTokens,
    0,
  );
}

// What a finished step produced. The count and its unit fill the number columns, as in "13 findings". The caller
// picks the unit's form for the count.
export type Outcome = { count?: number; unit?: string; detail?: string };

// The cells of one row. Cells may carry styles, which take no width.
export type RowCells = { label?: string; count?: string; unit?: string; detail?: string; time?: string; note?: string };

// A cell longer than its column pushes the rest of the row right, so nothing is cut.
export function layoutRow(cells: RowCells): string {
  return [
    padEnd(cells.label ?? "", LABEL_WIDTH),
    padStart(cells.count ?? "", COUNT_WIDTH),
    COUNT_GAP,
    padEnd(cells.unit ?? "", UNIT_WIDTH),
    padEnd(cells.detail ?? "", DETAIL_WIDTH),
    padStart(cells.time ?? "", TIME_WIDTH),
    cells.note ? `${COUNT_GAP}${cells.note}` : "",
  ]
    .join("")
    .trimEnd();
}

function width(text: string): number {
  return stripVTControlCharacters(text).length;
}

// Keeps one space after a cell that fills its column, so neighbouring cells never touch.
function padEnd(text: string, size: number): string {
  if (!text) return " ".repeat(size);
  return text + " ".repeat(Math.max(1, size - width(text)));
}

function padStart(text: string, size: number): string {
  return " ".repeat(Math.max(0, size - width(text))) + text;
}

type BoardStatus = "queued" | "running" | "done" | "failed";

type BoardEntry = {
  label: string;
  // The slice a review task covers. Shown in the detail column.
  group?: string;
  status: BoardStatus;
  startedAt?: number;
  endedAt?: number;
  // What a finished task produced, such as findings. Summed in the board's stage row.
  count?: number;
  detail?: string;
  // A failure's message, which follows the time because it can be any length.
  note?: string;
};

type Board = {
  label: string;
  // The unit for the summed count, such as "findings".
  unit: (count: number) => string;
  startedAt: number;
  entries: Map<string, BoardEntry>;
  // Set when the board ends. Replaces the running count and detail.
  outcome?: Outcome;
};

// Writes run progress to stderr, so stdout carries only the report.
// Single tasks share one spinner and print one row when they end. A group of parallel tasks gets a board: a stage
// row with one row under it for each task.
export class ProgressView {
  private readonly output = process.stderr;
  // Clack puts a blank guide line before each entry by default. Leaving it out keeps the run compact.
  private readonly logOptions = { output: process.stderr, spacing: 0 };
  // Spinners and boards redraw with escape codes, which clutter logs and pipes.
  private readonly animated = Boolean(process.stderr.isTTY);
  private readonly startedAt = Date.now();
  private readonly running = new Map<string, { label: string; startedAt: number }>();
  private readonly stats = new Map<string, SessionCost>();
  private totalCostUsd = 0;
  private totalTokens = 0;
  private activeSpinner: SpinnerResult | undefined;
  private board: Board | undefined;
  private frame = 0;
  private boardTimer: ReturnType<typeof setInterval> | undefined;

  get costUsd(): number {
    return this.totalCostUsd;
  }

  get tokens(): number {
    return this.totalTokens;
  }

  get sessions(): SessionCost[] {
    return [...this.stats.values()];
  }

  title(text: string): void {
    intro(text, { output: this.output });
  }

  note(text: string): void {
    this.write(() => log.info(this.style("dim", text), this.logOptions));
  }

  // Something the user should know before trusting the review.
  warn(text: string): void {
    this.write(() => log.warn(text, this.logOptions));
  }

  // A session that ended without a result reports no cost.
  recordSession(stats: SessionStats): void {
    if (!stats.usage) return;
    const tokens = countTokens(stats.usage.modelUsage);
    this.stats.set(stats.name, { name: stats.name, turns: stats.usage.turns, tokens, costUsd: stats.usage.costUsd });
    this.totalCostUsd += stats.usage.costUsd;
    this.totalTokens += tokens;
  }

  // Shows every task in the group as queued until it starts.
  beginBoard(label: string, tasks: readonly { key: string; label: string; group?: string }[], unit: (count: number) => string): void {
    this.clearSpinner();
    this.board = {
      label,
      unit,
      startedAt: Date.now(),
      entries: new Map(tasks.map((task) => [task.key, { label: task.label, group: task.group, status: "queued" }])),
    };
    if (!this.animated) {
      log.step(label, this.logOptions);
      return;
    }
    this.boardTimer = setInterval(() => {
      this.frame += 1;
      this.renderBoard();
    }, FRAME_INTERVAL_MS);
    this.renderBoard();
  }

  addBoardTask(task: { key: string; label: string; group?: string }): void {
    if (!this.board || this.board.entries.has(task.key)) return;
    this.board.entries.set(task.key, { label: task.label, group: task.group, status: "queued" });
    if (this.animated) this.renderBoard();
  }

  // Without an outcome, the stage row sums the task counts and says how many sessions ran.
  endBoard(outcome?: Outcome): void {
    const board = this.board;
    if (!board) return;
    if (this.boardTimer) clearInterval(this.boardTimer);
    this.boardTimer = undefined;
    board.outcome = outcome ?? this.boardOutcome(board);
    if (this.animated) {
      this.renderBoard();
      logUpdateStderr.done();
    } else {
      log.success(this.stageRow(board.label, board.outcome, formatDuration(Date.now() - board.startedAt)), this.logOptions);
    }
    this.board = undefined;
  }

  start(key: string, label: string): void {
    const entry = this.board?.entries.get(key);
    if (entry) {
      entry.status = "running";
      entry.startedAt = Date.now();
      if (!this.animated) log.message(this.style("dim", `${[entry.group, label].filter(Boolean).join(" · ")} started`), this.logOptions);
      else this.renderBoard();
      return;
    }
    this.running.set(key, { label, startedAt: Date.now() });
    if (!this.animated) log.step(this.style("dim", `${label} started`), this.logOptions);
    this.refreshSpinner();
  }

  succeed(key: string, outcome: Outcome = {}): void {
    const entry = this.board?.entries.get(key);
    if (entry) {
      this.endEntry(entry, "done", outcome);
      return;
    }
    const task = this.endTask(key);
    this.write(() => log.success(this.stageRow(task.label, outcome, task.time), this.logOptions));
  }

  fail(key: string, message: string): void {
    const short = shorten(message);
    const entry = this.board?.entries.get(key);
    if (entry) {
      this.endEntry(entry, "failed", { detail: short });
      return;
    }
    const task = this.endTask(key);
    this.write(() => log.error(layoutRow({ label: this.style("bold", task.label), detail: short, time: this.dim(task.time) }), this.logOptions));
  }

  // A string from describe is the detail alone.
  async task<T>(key: string, label: string, run: () => Promise<T>, describe?: (result: T) => Outcome | string): Promise<T> {
    this.start(key, label);
    try {
      const result = await run();
      const outcome = describe?.(result);
      this.succeed(key, typeof outcome === "string" ? { detail: outcome } : outcome);
      return result;
    } catch (error) {
      this.fail(key, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  // A finished row with no task behind it, such as the report.
  stage(label: string, outcome: Outcome): void {
    this.write(() => log.success(this.stageRow(label, outcome), this.logOptions));
  }

  finish(summary: string): void {
    this.stop();
    outro(`Done in ${formatDuration(Date.now() - this.startedAt)} · ${summary}`, { output: this.output });
  }

  stop(): void {
    this.endBoard();
    this.clearSpinner();
  }

  private stageRow(label: string, outcome: Outcome, time?: string): string {
    return layoutRow({
      label: this.style("bold", label),
      count: outcome.count === undefined ? "" : this.style("bold", String(outcome.count)),
      unit: outcome.unit,
      detail: this.dim(outcome.detail),
      time: this.dim(time),
    });
  }

  private endEntry(entry: BoardEntry, status: "done" | "failed", outcome: Outcome): void {
    entry.status = status;
    entry.endedAt = Date.now();
    if (status === "done") {
      entry.count = outcome.count;
      entry.detail = outcome.detail;
    } else {
      entry.note = outcome.detail;
    }
    if (this.animated) this.renderBoard();
    // Without redraws each task prints once, when it ends.
    else (status === "done" ? log.success : log.error)(this.entryRow(entry), this.logOptions);
  }

  private endTask(key: string): { label: string; time: string } {
    const task = this.running.get(key);
    this.running.delete(key);
    return { label: task?.label ?? key, time: task ? formatDuration(Date.now() - task.startedAt) : "" };
  }

  private renderBoard(): void {
    const board = this.board;
    if (!board) return;
    const done = board.outcome !== undefined;
    const symbol = done ? this.style("green", "◆") : this.style("magenta", this.spinnerFrame());
    const guide = this.style("gray", "│");
    const time = formatDuration(Date.now() - board.startedAt);
    const lines = [
      `${symbol}  ${this.stageRow(board.label, board.outcome ?? this.runningOutcome(board), time)}`,
      ...[...board.entries.values()].map((entry) => `${guide}  ${this.entryRow(entry)}`),
    ];
    logUpdateStderr(lines.join("\n"));
  }

  private runningOutcome(board: Board): Outcome {
    const entries = [...board.entries.values()];
    const finished = entries.filter(isFinished);
    if (finished.length === 0) return { detail: `${plural(entries.length, "session")} queued` };
    const count = sumCounts(finished);
    return { count, unit: board.unit(count), detail: `${finished.length} of ${entries.length} sessions done` };
  }

  private boardOutcome(board: Board): Outcome {
    const entries = [...board.entries.values()];
    const count = sumCounts(entries.filter(isFinished));
    const failed = entries.filter((entry) => entry.status === "failed").length;
    const detail = [`from ${plural(entries.length, "session")}`, ...(failed > 0 ? [`${failed} failed`] : [])].join(" · ");
    return { count, unit: board.unit(count), detail };
  }

  // A task row: its count or status mark, its label, then its slice or what it found.
  private entryRow(entry: BoardEntry): string {
    const quiet = entry.status === "queued" || (entry.status === "done" && entry.count === 0);
    const detail = [entry.group, entry.detail].filter(Boolean).join(" · ");
    const time = entry.startedAt ? formatDuration((entry.endedAt ?? Date.now()) - entry.startedAt) : "";
    return layoutRow({
      count: this.entryMark(entry),
      unit: quiet ? this.dim(entry.label) : entry.label,
      detail: this.dim(detail),
      time: this.dim(time),
      note: entry.note && this.style("red", entry.note),
    });
  }

  private entryMark(entry: BoardEntry): string {
    switch (entry.status) {
      case "queued":
        return this.style("gray", "○");
      case "running":
        return this.style("magenta", this.spinnerFrame());
      case "failed":
        return this.style("red", "■");
      case "done":
        if (entry.count === undefined) return this.style("green", "◆");
        return entry.count === 0 ? this.dim("0") : this.style("bold", String(entry.count));
    }
  }

  private spinnerFrame(): string {
    return SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length] ?? "◒";
  }

  // Logging while the spinner draws would interleave output, so clear it first.
  private write(print: () => void): void {
    this.clearSpinner();
    print();
    this.refreshSpinner();
  }

  private refreshSpinner(): void {
    if (!this.animated) return;
    if (this.running.size === 0) {
      this.clearSpinner();
      return;
    }
    const message = [...this.running.values()].map((task) => task.label).join(", ");
    if (this.activeSpinner) {
      this.activeSpinner.message(message);
      return;
    }
    this.activeSpinner = spinner({ output: this.output, withGuide: false });
    this.activeSpinner.start(message);
  }

  private clearSpinner(): void {
    this.activeSpinner?.clear();
    this.activeSpinner = undefined;
  }

  // Leaves empty text unstyled, so an empty cell adds no escape codes.
  private dim(text: string | undefined): string {
    return text ? this.style("dim", text) : "";
  }

  private style(format: Style, text: string): string {
    return styleText(format, text, { stream: this.output });
  }
}

function sumCounts(entries: readonly BoardEntry[]): number {
  return entries.reduce((sum, entry) => sum + (entry.count ?? 0), 0);
}

function isFinished(entry: BoardEntry): boolean {
  return entry.status === "done" || entry.status === "failed";
}

function shorten(text: string): string {
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}
