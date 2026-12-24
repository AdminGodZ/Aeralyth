import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type LineSearch, lineMatcher, matchingLines } from "@/mcp/line-search";
import { PatternSearch } from "@/mcp/pattern-search";

let folder: string;
const start = (search: LineSearch) =>
  new Worker(pathToFileURL(path.join(folder, "worker.mjs")), {
    workerData: search,
  });
const search = (pattern: string): LineSearch => ({
  pattern,
  regex: true,
  caseSensitive: false,
});

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "aeralyth-test-"));
  await build({
    entryPoints: ["src/mcp/pattern-worker.ts"],
    outfile: path.join(folder, "worker.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "error",
  });
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe("PatternSearch", () => {
  it("finds the same lines as a search in this thread", async () => {
    const texts = Array.from(
      { length: 40 },
      (_, file) =>
        `first ${file}\r\nTODO ${file}\n${"x".repeat(500)} todo\nlast\ntodo`,
    );
    const patterns = new PatternSearch(start, search("todo"));
    try {
      const found = await Promise.all(
        texts.map((text) => patterns.search(text, 2)),
      );
      expect(found).toEqual(
        texts.map((text) =>
          matchingLines(text, lineMatcher(search("todo")), 2),
        ),
      );
      expect(found[3]).toEqual([
        { line: 2, text: "TODO 3" },
        { line: 3, text: `${"x".repeat(400)}…` },
      ]);
    } finally {
      patterns.close();
    }
  });

  it("stops a pattern that never comes to an end", async () => {
    const patterns = new PatternSearch(start, search("^(a+)+$"), 300);
    const startedAt = performance.now();
    let turns = 0;
    const ticking = setInterval(() => {
      turns += 1;
    }, 10);
    try {
      const results = await Promise.allSettled([
        patterns.search("aaa", 10),
        patterns.search(`${"a".repeat(60)}!`, 10),
        patterns.search("aaa", 10),
      ]);
      expect(results.map((result) => result.status)).toEqual([
        "fulfilled",
        "rejected",
        "rejected",
      ]);
      expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(
        /took longer than 0\.3 seconds/u,
      );
      expect(performance.now() - startedAt).toBeLessThan(5_000);
      // Everything else went on meanwhile.
      expect(turns).toBeGreaterThan(5);
    } finally {
      clearInterval(ticking);
      patterns.close();
    }
  });

  it("counts the time of all texts together", async () => {
    const patterns = new PatternSearch(start, search("^(a+)+$"), 400);
    try {
      const slow = `${"a".repeat(22)}!\n`;
      const searches = Array.from({ length: 2_000 }, () =>
        patterns.search(slow.repeat(2), 10),
      );
      await expect(Promise.all(searches)).rejects.toThrow(/took longer/u);
      await Promise.allSettled(searches);
    } finally {
      patterns.close();
    }
  });

  it("ends what is still being searched when it is closed", async () => {
    const patterns = new PatternSearch(start, search("^(a+)+$"));
    const pending = patterns.search(`${"a".repeat(60)}!`, 10);
    setTimeout(() => patterns.close(), 50);
    await expect(pending).rejects.toThrow("The search was stopped.");
  });
});
