import { styleText } from "node:util";
import { intro, log, outro, spinner, type SpinnerResult } from "@clack/prompts";
import { logUpdateStderr } from "log-update";
import type { ModelUsage } from "@anthropic-ai/claude-agent-sdk";
import type { SessionStats } from "./agent.ts";
import { formatCost, formatTokens } from "./format.ts";

type Style = Parameters<typeof styleText>[0];

const MAX_ERROR_LENGTH = 100;
const LABEL_WIDTH = 20;
const SPINNER_FRAMES = ["◒", "◐", "◓", "◑"];
const FRAME_INTERVAL_MS = 120;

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

type BoardStatus = "queued" | "running" | "done" | "failed";

type BoardEntry = {
  label: string;
  status: BoardStatus;
  startedAt?: number;
  detail?: string;
};

type Board = {
  title: string;
  entries: Map<string, BoardEntry>;
};

// Writes run progress to stderr, so stdout carries only the report.
// Single tasks share one spinner. A group of parallel tasks gets a board that lists every task.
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

  // A session that ended without a result reports no cost.
  recordSession(stats: SessionStats): void {
    if (!stats.usage) return;
    const tokens = countTokens(stats.usage.modelUsage);
    this.stats.set(stats.name, { name: stats.name, turns: stats.usage.turns, tokens, costUsd: stats.usage.costUsd });
    this.totalCostUsd += stats.usage.costUsd;
    this.totalTokens += tokens;
  }

  // Shows every task in the group as queued until it starts.
  beginBoard(title: string, tasks: readonly { key: string; label: string }[]): void {
    this.clearSpinner();
    this.board = {
      title,
      entries: new Map(tasks.map((task) => [task.key, { label: task.label, status: "queued" }])),
    };
    if (!this.animated) {
      log.step(title, this.logOptions);
      return;
    }
    this.boardTimer = setInterval(() => {
      this.frame += 1;
      this.renderBoard();
    }, FRAME_INTERVAL_MS);
    this.renderBoard();
  }

  endBoard(): void {
    if (!this.board) return;
    if (this.boardTimer) clearInterval(this.boardTimer);
    this.boardTimer = undefined;
    if (this.animated) {
      this.renderBoard();
      logUpdateStderr.done();
    }
    this.board = undefined;
  }

  start(key: string, label: string): void {
    const entry = this.board?.entries.get(key);
    if (entry) {
      entry.status = "running";
      entry.startedAt = Date.now();
      if (!this.animated) log.message(this.style("dim", `${label} started`), this.logOptions);
      else this.renderBoard();
      return;
    }
    this.running.set(key, { label, startedAt: Date.now() });
    if (!this.animated) log.step(this.style("dim", `${label} started`), this.logOptions);
    this.refreshSpinner();
  }

  succeed(key: string, detail?: string): void {
    if (this.endBoardEntry(key, "done", detail)) return;
    const line = this.endLine(key, detail);
    this.write(() => log.success(line, this.logOptions));
  }

  fail(key: string, detail: string): void {
    const short = shorten(detail);
    if (this.endBoardEntry(key, "failed", short)) return;
    const line = this.endLine(key, short);
    this.write(() => log.error(line, this.logOptions));
  }

  async task<T>(key: string, label: string, run: () => Promise<T>, describe?: (result: T) => string): Promise<T> {
    this.start(key, label);
    try {
      const result = await run();
      this.succeed(key, describe?.(result));
      return result;
    } catch (error) {
      this.fail(key, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  finish(summary: string): void {
    this.stop();
    outro(`Done in ${formatDuration(Date.now() - this.startedAt)} · ${summary}`, { output: this.output });
  }

  stop(): void {
    this.endBoard();
    this.clearSpinner();
  }

  private endBoardEntry(key: string, status: "done" | "failed", detail?: string): boolean {
    const entry = this.board?.entries.get(key);
    if (!entry) return false;
    entry.status = status;
    entry.detail = this.details(key, detail, entry.startedAt);
    if (this.animated) {
      this.renderBoard();
    } else {
      const print = status === "done" ? log.success : log.error;
      print(this.formatLine(entry.label, entry.detail), this.logOptions);
    }
    return true;
  }

  private renderBoard(): void {
    if (!this.board) return;
    const entries = [...this.board.entries.values()];
    const finished = entries.filter((entry) => entry.status === "done" || entry.status === "failed").length;
    const guide = this.style("gray", "│");
    const lines = [
      `${this.style("cyan", "◇")}  ${this.board.title} ${this.style("dim", `${finished}/${entries.length}`)}`,
      ...entries.map((entry) => `${guide}  ${this.boardSymbol(entry.status)} ${this.boardLine(entry)}`),
    ];
    logUpdateStderr(lines.join("\n"));
  }

  private boardSymbol(status: BoardStatus): string {
    switch (status) {
      case "queued":
        return this.style("gray", "○");
      case "running":
        return this.style("magenta", SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length] ?? "◒");
      case "done":
        return this.style("green", "◆");
      case "failed":
        return this.style("red", "■");
    }
  }

  private boardLine(entry: BoardEntry): string {
    switch (entry.status) {
      case "queued":
        return this.style("gray", entry.label);
      case "running":
        return this.formatLine(entry.label, `running · ${formatDuration(Date.now() - (entry.startedAt ?? Date.now()))}`);
      default:
        return this.formatLine(entry.label, entry.detail);
    }
  }

  private details(key: string, detail: string | undefined, startedAt: number | undefined): string {
    // A task may run several sessions, named "<key>" and "<key>:<step>".
    const stats = [...this.stats.values()].filter((entry) => entry.name === key || entry.name.startsWith(`${key}:`));
    const turns = stats.reduce((sum, entry) => sum + entry.turns, 0);
    const tokens = stats.reduce((sum, entry) => sum + entry.tokens, 0);
    const costUsd = stats.reduce((sum, entry) => sum + entry.costUsd, 0);
    return [
      detail,
      ...(stats.length > 0 ? [`${turns} turns`, formatTokens(tokens), formatCost(costUsd)] : []),
      ...(startedAt ? [formatDuration(Date.now() - startedAt)] : []),
    ]
      .filter(Boolean)
      .join(" · ");
  }

  private formatLine(label: string, detail?: string): string {
    return `${label.padEnd(LABEL_WIDTH)} ${this.style("dim", detail ?? "")}`.trimEnd();
  }

  private endLine(key: string, detail?: string): string {
    const task = this.running.get(key);
    this.running.delete(key);
    return this.formatLine(task?.label ?? key, this.details(key, detail, task?.startedAt));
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

  private style(format: Style, text: string): string {
    return styleText(format, text, { stream: this.output });
  }
}

function shorten(text: string): string {
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
}
