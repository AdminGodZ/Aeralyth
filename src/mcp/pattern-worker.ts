/**
 * Worker-thread entry that searches texts with a regular expression. Some
 * expressions take practically forever on some lines and cannot be stopped
 * from within, but a thread can be ended.
 */
import { parentPort, workerData } from "node:worker_threads";

import { type LineSearch, lineMatcher, matchingLines } from "@/mcp/line-search";
import type { PatternAnswer, PatternRequest } from "@/mcp/pattern-search";

const matches = lineMatcher(workerData as LineSearch);
const answer = (message: PatternAnswer) => parentPort?.postMessage(message);

parentPort?.on("message", ({ text, maxMatches }: PatternRequest) => {
  const startedAt = performance.now();
  const found = matchingLines(text, matches, maxMatches);
  answer({ found, milliseconds: performance.now() - startedAt });
});
answer("ready");
