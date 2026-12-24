import type { Worker } from "node:worker_threads";

import type { LineMatch, LineSearch } from "@/mcp/line-search";
import { describe } from "@/mcp/stdio-server";

export type PatternRequest = { text: string; maxMatches: number };
export type PatternAnswer =
  | "ready"
  | { found: LineMatch[]; milliseconds: number };

export type StartPatternWorker = (search: LineSearch) => Worker;

/** What one search may spend on matching, however many files it reads. */
const MATCHING_LIMIT_MS = 10_000;

/** Searches texts for one regular expression on a thread of its own. */
export class PatternSearch {
  private readonly worker: Worker;
  private readonly ready: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private failure: Error | null = null;
  private onFailure: ((failure: Error) => void) | null = null;
  private onAnswer: ((answer: PatternAnswer) => void) | null = null;
  private left: number;

  constructor(
    start: StartPatternWorker,
    search: LineSearch,
    private readonly limitMs: number = MATCHING_LIMIT_MS,
  ) {
    this.left = limitMs;
    this.worker = start(search);
    this.worker.unref();
    this.worker.on("message", (answer: PatternAnswer) =>
      this.onAnswer?.(answer),
    );
    this.worker.on("error", (error) =>
      this.stop(new Error(`The search failed: ${describe(error)}`)),
    );
    this.ready = this.answer().then(() => undefined);
    this.ready.catch(() => undefined);
  }

  /** The matching lines of one text; texts are searched one at a time. */
  search(text: string, maxMatches: number): Promise<LineMatch[]> {
    const result = this.queue.then(async () => {
      await this.ready;
      const answer = this.answer(this.left);
      this.worker.postMessage({ text, maxMatches } satisfies PatternRequest);
      const { found, milliseconds } = (await answer) as Exclude<
        PatternAnswer,
        "ready"
      >;
      this.left -= milliseconds;
      return found;
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  close(): void {
    this.stop(new Error("The search was stopped."));
  }

  private stop(failure: Error): void {
    this.failure ??= failure;
    this.onFailure?.(this.failure);
    void this.worker.terminate();
  }

  private answer(limitMs?: number): Promise<PatternAnswer> {
    return new Promise((resolve, reject) => {
      if (this.failure) {
        reject(this.failure);
        return;
      }
      let settled = false;
      const timer =
        limitMs === undefined
          ? undefined
          : setTimeout(
              // An answer that is already here still counts.
              () => setImmediate(() => settled || this.stopSlow()),
              Math.max(0, limitMs),
            );
      const settle = () => {
        settled = true;
        clearTimeout(timer);
        this.onAnswer = null;
        this.onFailure = null;
      };
      this.onAnswer = (answer) => {
        settle();
        resolve(answer);
      };
      this.onFailure = (failure) => {
        settle();
        reject(failure);
      };
    });
  }

  private stopSlow(): void {
    this.stop(
      new Error(
        `The search was stopped: matching this pattern took longer than ${this.limitMs / 1000} seconds. Use a simpler pattern without nested repetition such as (a+)+, or search for plain text.`,
      ),
    );
  }
}
