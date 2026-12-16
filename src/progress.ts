import { stripVTControlCharacters, styleText } from "node:util";
import { intro, log, outro } from "@clack/prompts";
import { logUpdateStderr } from "log-update";
import type { ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { SessionStats } from "./agent.ts";
import { formatTokenCount, formatUsd, plural } from "./format.ts";
import { providerForModel, providerMetadata, shortModelLabel } from "./models.ts";

type Style = Parameters<typeof styleText>[0];

const MAX_ERROR_LENGTH = 100;
const SPINNER_FRAMES = ["◒", "◐", "◓", "◑"];
const FRAME_INTERVAL_MS = 120;
const GUIDE = "│";

// Every row uses these columns: label, count, model, unit, detail, time and cost. A board's task rows leave the label
// empty, so their counts sit under the stage counts and one column of numbers runs down the view. With the three-column
// prefix of a symbol or guide, a row fits in 80 columns.
const LABEL_WIDTH = 14;
const COUNT_WIDTH = 3;
const COUNT_GAP = "  ";
const MODEL_WIDTH = 14;
const UNIT_WIDTH = 12;
const DETAIL_WIDTH = 18;
const TIME_WIDTH = 7;
const COST_WIDTH = 7;

// A table row names its reviewer, then one column per lens, then turns and tokens. Its time and cost line up with the
// time and cost of the other rows.
const TABLE_NAME_WIDTH = 14;
const TURNS_WIDTH = 7;
const TOKENS_WIDTH = 8;
const TABLE_TIME_COLUMN = LABEL_WIDTH + COUNT_WIDTH + COUNT_GAP.length + MODEL_WIDTH + UNIT_WIDTH + DETAIL_WIDTH;

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

// The cost of one session that returned a result. priced is false when its provider reports no cost, so its cost of 0
// is unknown, not free.
export type SessionCost = {
  name: string;
  model: string;
  turns: number;
  tokens: number;
  costUsd: number;
  priced: boolean;
};

// Cache reads resend the same prompt prefix on every turn, so they are left out.
export function countTokens(modelUsage: Record<string, ModelUsage>): number {
  return Object.values(modelUsage).reduce(
    (sum, usage) => sum + usage.inputTokens + usage.cacheCreationInputTokens + usage.outputTokens,
    0,
  );
}

// What a finished step produced. The count and its unit fill the number columns, as in "13 findings". The caller
// picks the unit's form for the count. model names the model that ran the step, such as sonnet:medium. passed marks a
// task that keeps or drops one item, and replaces its count with a tick or a cross.
export type Outcome = { count?: number; unit?: string; detail?: string; model?: string; passed?: boolean };

// The cells of one row. Cells may carry styles, which take no width. name spans the model and unit columns, for a row
// that names one item, such as a candidate.
export type RowCells = {
  label?: string;
  count?: string;
  model?: string;
  unit?: string;
  name?: string;
  detail?: string;
  time?: string;
  cost?: string;
  note?: string;
};

// A cell longer than its column pushes the rest of the row right, so nothing is cut.
export function layoutRow(cells: RowCells): string {
  const subject =
    cells.name === undefined
      ? padEnd(cells.model ?? "", MODEL_WIDTH) + padEnd(cells.unit ?? "", UNIT_WIDTH)
      : padEnd(cells.name, MODEL_WIDTH + UNIT_WIDTH);
  return [
    padEnd(cells.label ?? "", LABEL_WIDTH),
    padStart(cells.count ?? "", COUNT_WIDTH),
    COUNT_GAP,
    subject,
    padEnd(cells.detail ?? "", DETAIL_WIDTH),
    padStart(cells.time ?? "", TIME_WIDTH),
    padStart(cells.cost ?? "", COST_WIDTH),
    cells.note ? `${COUNT_GAP}${cells.note}` : "",
  ]
    .join("")
    .trimEnd();
}

export type TableCells = {
  name: string;
  columns: readonly { text: string; width: number }[];
  turns?: string;
  tokens?: string;
  time?: string;
  cost?: string;
};

export function layoutTableRow(cells: TableCells): string {
  const left = [
    padEnd(cells.name, TABLE_NAME_WIDTH),
    ...cells.columns.map((column) => padStart(column.text, column.width)),
    padStart(cells.turns ?? "", TURNS_WIDTH),
    padStart(cells.tokens ?? "", TOKENS_WIDTH),
  ].join("");
  return (padEnd(left, TABLE_TIME_COLUMN) + padStart(cells.time ?? "", TIME_WIDTH) + padStart(cells.cost ?? "", COST_WIDTH)).trimEnd();
}

// Each column fits its header and keeps one space before it.
export function tableColumnWidth(header: string): number {
  return header.length + 1;
}

// The cost cell of one session or a sum of them. Unpriced sessions read n/a, and a step without a session reads empty.
export function costCell(sessions: readonly SessionCost[]): string {
  if (sessions.length === 0) return "";
  if (sessions.some((session) => !session.priced)) return "n/a";
  return formatUsd(sessions.reduce((sum, session) => sum + session.costUsd, 0));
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

export type BoardTask = {
  key: string;
  label: string;
  // The slice a review task covers. Shown in the detail column.
  group?: string;
  // In a table board, the row and the column the task adds to, such as a reviewer and a lens.
  row?: string;
  column?: string;
  // A task that follows up another, such as a recheck. Shown under that task.
  parent?: string;
};

export type BoardEntry = BoardTask & {
  status: BoardStatus;
  startedAt?: number;
  endedAt?: number;
  // What a finished task produced, such as findings. Summed in the board's stage row.
  count?: number;
  passed?: boolean;
  detail?: string;
  // A failure's message, which follows the time because it can be any length.
  note?: string;
};

// What a board's task lines are drawn from.
export type BoardBody = { startedAt: number; columns?: readonly string[]; entries: readonly BoardEntry[] };

type Board = {
  label: string;
  // The unit for the summed count, such as "findings".
  unit: (count: number) => string;
  model?: string;
  // Set for a table board: one row per task row, one column per entry here.
  columns?: readonly string[];
  startedAt: number;
  entries: Map<string, BoardEntry>;
  // Set when the board ends. Replaces the running count and detail.
  outcome?: Outcome;
};

export type BoardOptions = { model?: string; columns?: readonly string[] };

// Styles text for one output and holds the spinner frame and the time to draw. Tests pass plain text.
export type Painter = { style: (format: Style, text: string) => string; spinner: string; now: number };

// Leaves empty text unstyled, so an empty cell adds no escape codes.
function dim(paint: Painter, text: string | undefined): string {
  return text ? paint.style("dim", text) : "";
}

// The lines under a board's stage row: a table when the board has columns, else one row per task with its
// follow-ups under it.
export function boardBody(board: BoardBody, stats: ReadonlyMap<string, SessionCost>, paint: Painter): string[] {
  if (board.columns) return tableLines(board, stats, paint);
  const keys = new Set(board.entries.map((entry) => entry.key));
  return board.entries
    .filter((entry) => entry.parent === undefined || !keys.has(entry.parent))
    .flatMap((entry) => [entry, ...board.entries.filter((child) => child.parent === entry.key)])
    .map((entry) => entryRow(entry, board.entries, stats, paint));
}

// One row per reviewer, in the order of its first task. A lens cell sums that reviewer's findings for the lens across
// slices. A failed task's message prints under the table.
function tableLines(board: BoardBody, stats: ReadonlyMap<string, SessionCost>, paint: Painter): string[] {
  const columns = (board.columns ?? []).map((name) => ({ name, width: tableColumnWidth(name) }));
  const header = layoutTableRow({
    name: "",
    columns: columns.map((column) => ({ text: dim(paint, column.name), width: column.width })),
    turns: dim(paint, "turns"),
    tokens: dim(paint, "tokens"),
    time: dim(paint, "time"),
    cost: dim(paint, "cost"),
  });
  const rows = [...new Set(board.entries.map((entry) => entry.row ?? ""))].map((row) => {
    const own = board.entries.filter((entry) => (entry.row ?? "") === row);
    const sessions = own.flatMap((entry) => stats.get(entry.key) ?? []);
    const started = own.some((entry) => entry.status !== "queued");
    const finished = own.every(isFinished);
    const lastEnd = Math.max(...own.map((entry) => entry.endedAt ?? 0));
    const time = started ? formatDuration((finished ? lastEnd : paint.now) - board.startedAt) : "";
    return layoutTableRow({
      name: row,
      columns: columns.map((column) => ({
        text: lensCell(own.filter((entry) => entry.column === column.name), paint),
        width: column.width,
      })),
      turns: dim(paint, sessions.length > 0 ? String(sessions.reduce((sum, session) => sum + session.turns, 0)) : ""),
      tokens: dim(paint, sessions.length > 0 ? formatTokenCount(sessions.reduce((sum, session) => sum + session.tokens, 0)) : ""),
      time: dim(paint, time),
      cost: dim(paint, finished ? costCell(sessions) : ""),
    });
  });
  const failures = board.entries
    .filter((entry) => entry.status === "failed")
    .map((entry) => {
      const where = [entry.row, entry.label].filter(Boolean).join(" ") + (entry.group ? ` · ${entry.group}` : "");
      return `${paint.style("red", "■")} ${dim(paint, `${where}:`)} ${paint.style("red", entry.note ?? "failed")}`;
    });
  return [header, ...rows, ...failures];
}

// Findings so far, after a spinner while a session runs and a red mark if one failed.
function lensCell(entries: readonly BoardEntry[], paint: Painter): string {
  if (entries.length === 0) return paint.style("gray", "—");
  if (entries.every((entry) => entry.status === "queued")) return paint.style("gray", "○");
  const marks = [
    entries.some((entry) => entry.status === "running") ? paint.style("magenta", paint.spinner) : "",
    entries.some((entry) => entry.status === "failed") ? paint.style("red", "■") : "",
  ].join("");
  const count = boardCount(entries.filter((entry) => entry.status === "done"), entries);
  const shown = count > 0 ? paint.style("bold", String(count)) : dim(paint, "0");
  return marks ? `${marks} ${shown}` : shown;
}

// A task row: its count or status mark, its label, then its slice or what it found. A table board's task names its
// row in the model column. That row only prints without redraws, when each task prints as it ends.
export function entryRow(entry: BoardEntry, entries: readonly BoardEntry[], stats: ReadonlyMap<string, SessionCost>, paint: Painter): string {
  const passed = finalPassed(entry, entries);
  const quiet = entry.status === "queued" || (entry.status === "done" && entry.count === 0 && passed === undefined);
  const label = quiet ? dim(paint, entry.label) : entry.label;
  const overturned = passed !== undefined && passed !== entry.passed;
  const detail = dim(paint, overturned ? "overturned" : [entry.group, entry.detail].filter(Boolean).join(" · "));
  const time = dim(paint, entry.startedAt ? formatDuration((entry.endedAt ?? paint.now) - entry.startedAt) : "");
  const session = stats.get(entry.key);
  const cost = dim(paint, costCell(session ? [session] : []));
  const note = entry.note && paint.style("red", entry.note);
  const count = entryMark(entry, passed, paint);
  if (entry.row !== undefined) return layoutRow({ count, model: entry.row, unit: label, detail, time, cost, note });
  return layoutRow({ count, name: label, detail, time, cost, note });
}

function entryMark(entry: BoardEntry, passed: boolean | undefined, paint: Painter): string {
  switch (entry.status) {
    case "queued":
      return paint.style("gray", "○");
    case "running":
      return paint.style("magenta", paint.spinner);
    case "failed":
      return paint.style("red", "■");
    case "done":
      if (passed !== undefined) return passed ? paint.style("green", "✓") : dim(paint, "✗");
      if (entry.count === undefined) return paint.style("green", "◆");
      return entry.count === 0 ? dim(paint, "0") : paint.style("bold", String(entry.count));
  }
}

// A finished follow-up that decided the same item overrides its parent's decision.
function finalPassed(entry: BoardEntry, entries: readonly BoardEntry[]): boolean | undefined {
  if (entry.passed === undefined) return undefined;
  const followUp = entries.findLast((child) => child.parent === entry.key && child.status === "done" && child.passed !== undefined);
  return followUp?.passed ?? entry.passed;
}

// The board's count from its finished tasks. A task that keeps or drops one item counts 1 when its final decision
// keeps it. A follow-up counts nothing itself, so a recheck never counts twice.
export function boardCount(finished: readonly BoardEntry[], all: readonly BoardEntry[]): number {
  return finished.reduce((sum, entry) => {
    if (entry.parent !== undefined) return sum;
    if (entry.passed !== undefined) return sum + (finalPassed(entry, all) ? 1 : 0);
    return sum + (entry.count ?? 0);
  }, 0);
}

function isFinished(entry: BoardEntry): boolean {
  return entry.status === "done" || entry.status === "failed";
}

function shorten(text: string): string {
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}

// Writes run progress to stderr, so stdout carries only the report.
// Single tasks share one spinner and print one row when they end. A group of parallel tasks gets a board: a stage
// row with one row under it for each task, or a table when the board has columns.
export class ProgressView {
  private readonly output = process.stderr;
  // Clack puts a blank guide line before each entry, which separates the steps.
  private readonly logOptions = { output: process.stderr };
  // A board's task lines belong to its step, so they get no blank line.
  private readonly taskLogOptions = { output: process.stderr, spacing: 0 };
  // Spinners and boards redraw with escape codes, which clutter logs and pipes.
  private readonly animated: boolean;
  // Off for plain output, so a pseudo-terminal that an agent reads gets no escape codes.
  private readonly colored: boolean;
  private readonly startedAt = Date.now();
  private readonly running = new Map<string, { label: string; startedAt: number }>();
  private readonly stats = new Map<string, SessionCost>();
  private totalCostUsd = 0;
  private totalTokens = 0;
  private board: Board | undefined;
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  // True while log-update holds lines on screen, so a log clears them first.
  private live = false;

  // plain prints each step once, with no redraws or colour. Agents that run commands in a pseudo-terminal pass it,
  // because there every redraw lands in the output they read.
  constructor(options: { plain?: boolean } = {}) {
    this.animated = Boolean(process.stderr.isTTY) && !options.plain;
    this.colored = !options.plain;
  }

  get costUsd(): number {
    return this.totalCostUsd;
  }

  get tokens(): number {
    return this.totalTokens;
  }

  // False when no session reported a cost, so a total of 0 would mean nothing.
  get priced(): boolean {
    return [...this.stats.values()].some((session) => session.priced);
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
    const priced = providerMetadata(providerForModel(stats.model)).reportsCost;
    this.stats.set(stats.name, {
      name: stats.name,
      model: stats.model,
      turns: stats.usage.turns,
      tokens,
      costUsd: stats.usage.costUsd,
      priced,
    });
    this.totalCostUsd += stats.usage.costUsd;
    this.totalTokens += tokens;
  }

  // Shows every task in the group as queued until it starts.
  beginBoard(label: string, tasks: readonly BoardTask[], unit: (count: number) => string, options: BoardOptions = {}): void {
    this.clearLive();
    this.board = {
      label,
      unit,
      model: options.model,
      columns: options.columns,
      startedAt: Date.now(),
      entries: new Map(tasks.map((task) => [task.key, { ...task, status: "queued" }])),
    };
    if (!this.animated) {
      log.step(label, this.logOptions);
      return;
    }
    this.renderLive();
  }

  addBoardTask(task: BoardTask): void {
    if (!this.board || this.board.entries.has(task.key)) return;
    this.board.entries.set(task.key, { ...task, status: "queued" });
    if (this.animated) this.renderLive();
  }

  // Without an outcome, the stage row sums the task counts and says how many sessions ran.
  endBoard(outcome?: Outcome): void {
    const board = this.board;
    if (!board) return;
    board.outcome = outcome ?? this.boardOutcome(board);
    if (this.animated) {
      logUpdateStderr([this.style("gray", GUIDE), ...this.boardLines(board)].join("\n"));
      logUpdateStderr.done();
      this.live = false;
    } else {
      log.success(this.stageRow(board.label, { model: board.model, ...board.outcome }, formatDuration(Date.now() - board.startedAt)), this.logOptions);
      if (board.columns) log.message(boardBody(this.body(board), this.stats, this.painter()).join("\n"), this.taskLogOptions);
    }
    this.board = undefined;
    this.syncTimer();
  }

  start(key: string, label: string): void {
    const entry = this.board?.entries.get(key);
    if (entry) {
      entry.status = "running";
      entry.startedAt = Date.now();
      if (!this.animated) {
        log.message(this.style("dim", `${[entry.row, entry.group, label].filter(Boolean).join(" · ")} started`), this.taskLogOptions);
      } else this.renderLive();
      return;
    }
    this.running.set(key, { label, startedAt: Date.now() });
    if (!this.animated) log.step(this.style("dim", `${label} started`), this.logOptions);
    else this.renderLive();
  }

  succeed(key: string, outcome: Outcome = {}): void {
    const entry = this.board?.entries.get(key);
    if (entry) {
      this.endEntry(entry, "done", outcome);
      return;
    }
    const task = this.endTask(key);
    this.write(() => log.success(this.stageRow(task.label, outcome, task.time, this.cost(key)), this.logOptions));
  }

  fail(key: string, message: string): void {
    const short = shorten(message);
    const entry = this.board?.entries.get(key);
    if (entry) {
      this.endEntry(entry, "failed", { detail: short });
      return;
    }
    const task = this.endTask(key);
    this.write(() =>
      log.error(
        layoutRow({ label: this.style("bold", task.label), detail: short, time: this.dim(task.time), cost: this.dim(this.cost(key)) }),
        this.logOptions,
      ),
    );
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
    const unpriced = this.unpricedNote();
    if (unpriced) log.message(this.style("dim", unpriced), this.logOptions);
    outro(`Done in ${formatDuration(Date.now() - this.startedAt)} · ${summary}`, { output: this.output });
  }

  stop(): void {
    this.endBoard();
    this.running.clear();
    this.clearLive();
    this.syncTimer();
  }

  // Names the models whose sessions report no cost, and the tokens the total leaves out.
  private unpricedNote(): string | undefined {
    const unpriced = [...this.stats.values()].filter((session) => !session.priced);
    if (unpriced.length === 0) return undefined;
    const models = [...new Set(unpriced.map((session) => shortModelLabel(session.model)))];
    const tokens = formatTokenCount(unpriced.reduce((sum, session) => sum + session.tokens, 0));
    const names = models.length === 1 ? models[0] : `${models.slice(0, -1).join(", ")} and ${models.at(-1)}`;
    return models.length === 1
      ? `${names} reports no cost, so the cost leaves out its ${tokens} tokens.`
      : `${names} report no cost, so the cost leaves out their ${tokens} tokens.`;
  }

  private cost(key: string): string {
    const session = this.stats.get(key);
    return costCell(session ? [session] : []);
  }

  private stageRow(label: string, outcome: Outcome, time?: string, cost?: string): string {
    return layoutRow({
      label: this.style("bold", label),
      count: outcome.count === undefined ? "" : this.style("bold", String(outcome.count)),
      model: this.dim(outcome.model),
      unit: outcome.unit,
      detail: this.dim(outcome.detail),
      time: this.dim(time),
      cost: this.dim(cost),
    });
  }

  private endEntry(entry: BoardEntry, status: "done" | "failed", outcome: Outcome): void {
    entry.status = status;
    entry.endedAt = Date.now();
    if (status === "done") {
      entry.count = outcome.count;
      entry.passed = outcome.passed;
      entry.detail = outcome.detail;
    } else {
      entry.note = outcome.detail;
    }
    if (this.animated) this.renderLive();
    // Without redraws each task prints once, when it ends.
    else (status === "done" ? log.success : log.error)(this.entryRow(entry), this.taskLogOptions);
  }

  private endTask(key: string): { label: string; time: string } {
    const task = this.running.get(key);
    this.running.delete(key);
    return { label: task?.label ?? key, time: task ? formatDuration(Date.now() - task.startedAt) : "" };
  }

  // The board, or the spinner for single tasks, drawn below a guide line so it keeps the space between steps.
  private renderLive(): void {
    if (!this.animated) return;
    const lines = this.board ? this.boardLines(this.board) : this.spinnerLines();
    if (lines.length === 0) {
      this.clearLive();
    } else {
      logUpdateStderr([this.style("gray", GUIDE), ...lines].join("\n"));
      this.live = true;
    }
    this.syncTimer();
  }

  private spinnerLines(): string[] {
    const tasks = [...this.running.values()];
    const first = tasks[0];
    if (!first) return [];
    const label = tasks.map((task) => task.label).join(", ");
    return [`${this.style("magenta", this.spinnerFrame())}  ${layoutRow({ label: this.style("bold", label), time: this.dim(formatDuration(Date.now() - first.startedAt)) })}`];
  }

  // Redraws while something runs, and stops when nothing does.
  private syncTimer(): void {
    const active = this.animated && (this.board !== undefined || this.running.size > 0);
    if (active && !this.timer) {
      this.timer = setInterval(() => {
        this.frame += 1;
        this.renderLive();
      }, FRAME_INTERVAL_MS);
    } else if (!active && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private clearLive(): void {
    if (!this.live) return;
    logUpdateStderr.clear();
    this.live = false;
  }

  private boardLines(board: Board): string[] {
    const done = board.outcome !== undefined;
    const symbol = done ? this.style("green", "◆") : this.style("magenta", this.spinnerFrame());
    const guide = this.style("gray", GUIDE);
    const time = formatDuration(Date.now() - board.startedAt);
    const outcome = { model: board.model, ...(board.outcome ?? this.runningOutcome(board)) };
    const body = boardBody(this.body(board), this.stats, this.painter());
    return [`${symbol}  ${this.stageRow(board.label, outcome, time)}`, ...body.map((line) => `${guide}  ${line}`)];
  }

  private body(board: Board): BoardBody {
    return { startedAt: board.startedAt, columns: board.columns, entries: [...board.entries.values()] };
  }

  private entryRow(entry: BoardEntry): string {
    const entries = this.board ? [...this.board.entries.values()] : [entry];
    return entryRow(entry, entries, this.stats, this.painter());
  }

  private painter(): Painter {
    return { style: (format, text) => this.style(format, text), spinner: this.spinnerFrame(), now: Date.now() };
  }

  private runningOutcome(board: Board): Outcome {
    const entries = [...board.entries.values()];
    const finished = entries.filter(isFinished);
    if (finished.length === 0) return { detail: `${plural(entries.length, "session")} queued` };
    const count = boardCount(finished, entries);
    return { count, unit: board.unit(count), detail: `${finished.length} of ${entries.length} sessions` };
  }

  private boardOutcome(board: Board): Outcome {
    const entries = [...board.entries.values()];
    const count = boardCount(entries.filter(isFinished), entries);
    const failed = entries.filter((entry) => entry.status === "failed").length;
    const detail = [`from ${plural(entries.length, "session")}`, ...(failed > 0 ? [`${failed} failed`] : [])].join(" · ");
    return { count, unit: board.unit(count), detail };
  }

  private spinnerFrame(): string {
    return SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length] ?? "◒";
  }

  // Logging while log-update draws would interleave output, so clear it first.
  private write(print: () => void): void {
    this.clearLive();
    print();
    this.renderLive();
  }

  // Leaves empty text unstyled, so an empty cell adds no escape codes.
  private dim(text: string | undefined): string {
    return text ? this.style("dim", text) : "";
  }

  private style(format: Style, text: string): string {
    return this.colored ? styleText(format, text, { stream: this.output }) : text;
  }
}

