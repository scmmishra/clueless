import { styleText } from "node:util";
import { intro, log, outro, spinner, type SpinnerResult } from "@clack/prompts";
import type { SessionStats } from "./agent.ts";

const MAX_ERROR_LENGTH = 100;

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function formatCost(usd: number): string {
  return `~$${usd.toFixed(2)}`;
}

// Writes run progress to stderr, so stdout carries only the report.
// One spinner lists every running task. It is paused while a finished task is logged.
export class ProgressView {
  private readonly output = process.stderr;
  // Spinners redraw with escape codes, which clutter logs and pipes.
  private readonly animated = Boolean(process.stderr.isTTY);
  private readonly startedAt = Date.now();
  private readonly running = new Map<string, { label: string; startedAt: number }>();
  private readonly stats = new Map<string, SessionStats>();
  private totalCostUsd = 0;
  private activeSpinner: SpinnerResult | undefined;

  get costUsd(): number {
    return this.totalCostUsd;
  }

  title(text: string): void {
    intro(text, { output: this.output });
  }

  note(text: string): void {
    this.write(() => log.info(this.dim(text), { output: this.output }));
  }

  recordSession(stats: SessionStats): void {
    this.stats.set(stats.name, stats);
    this.totalCostUsd += stats.costUsd;
  }

  start(key: string, label: string): void {
    this.running.set(key, { label, startedAt: Date.now() });
    if (!this.animated) log.step(this.dim(`${label} started`), { output: this.output });
    this.refreshSpinner();
  }

  succeed(key: string, detail?: string): void {
    const line = this.endLine(key, detail);
    this.write(() => log.success(line, { output: this.output }));
  }

  fail(key: string, detail: string): void {
    const short = detail.length > MAX_ERROR_LENGTH ? `${detail.slice(0, MAX_ERROR_LENGTH)}…` : detail;
    const line = this.endLine(key, short);
    this.write(() => log.error(line, { output: this.output }));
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
    this.clearSpinner();
    outro(`Done in ${formatDuration(Date.now() - this.startedAt)} · ${summary}`, { output: this.output });
  }

  stop(): void {
    this.clearSpinner();
  }

  private endLine(key: string, detail?: string): string {
    const task = this.running.get(key);
    this.running.delete(key);
    const stats = this.stats.get(key);
    const parts = [
      detail,
      ...(stats ? [`${stats.turns} turns`, formatCost(stats.costUsd)] : []),
      ...(task ? [formatDuration(Date.now() - task.startedAt)] : []),
    ].filter(Boolean);
    return `${(task?.label ?? key).padEnd(20)} ${this.dim(parts.join(" · "))}`;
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
    this.activeSpinner = spinner({ output: this.output });
    this.activeSpinner.start(message);
  }

  private clearSpinner(): void {
    this.activeSpinner?.clear();
    this.activeSpinner = undefined;
  }

  private dim(text: string): string {
    return styleText("dim", text, { stream: this.output });
  }
}
