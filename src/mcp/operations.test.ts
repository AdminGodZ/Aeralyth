import { describe, expect, it } from "vitest";

import { globMatcher, lineMatcher } from "@/mcp/line-search";
import { applyTextEdits } from "@/mcp/operations";

describe("applyTextEdits", () => {
  it("replaces a unique match and applies edits in order", () => {
    expect(
      applyTextEdits("alpha beta gamma", [
        { oldText: "beta", newText: "BETA" },
        { oldText: "BETA gamma", newText: "done" },
      ]),
    ).toEqual({ text: "alpha done", replacements: 2 });
  });

  it("refuses ambiguous and missing text unless asked to replace all", () => {
    expect(() =>
      applyTextEdits("a-a-a", [{ oldText: "a", newText: "b" }]),
    ).toThrow(/occurs 3 times/);
    expect(() =>
      applyTextEdits("abc", [{ oldText: "x", newText: "y" }]),
    ).toThrow(/not found/);
    expect(
      applyTextEdits("a-a-a", [
        { oldText: "a", newText: "b", replaceAll: true },
      ]),
    ).toEqual({ text: "b-b-b", replacements: 3 });
  });

  it("inserts replacement text literally, without $ patterns", () => {
    expect(
      applyTextEdits("price", [{ oldText: "price", newText: "$& $1 $$" }]),
    ).toEqual({ text: "$& $1 $$", replacements: 1 });
  });

  it("names the failing edit when there are several", () => {
    expect(() =>
      applyTextEdits("abc", [
        { oldText: "a", newText: "x" },
        { oldText: "zzz", newText: "y" },
      ]),
    ).toThrow(/^Edit 2: /);
  });
});

describe("globMatcher", () => {
  it("matches * and ? against whole names, ignoring case", () => {
    const markdown = globMatcher("*.md");
    expect(markdown("notes.md")).toBe(true);
    expect(markdown("NOTES.MD")).toBe(true);
    expect(markdown("notes.mdx")).toBe(false);
    expect(globMatcher("report-?.txt")("report-1.txt")).toBe(true);
    expect(globMatcher("a.b")("axb")).toBe(false);
    expect(globMatcher("*")("")).toBe(true);
    expect(globMatcher("*2026*.md")("plan 2025 2026-final.md")).toBe(true);
    expect(globMatcher("*ab*ab")("ab")).toBe(false);
    expect(globMatcher("?.txt")("👋.txt")).toBe(true);
  });

  it("answers at once for a glob with many stars", () => {
    const startedAt = performance.now();
    expect(globMatcher(`${"*a".repeat(99)}b`)("a".repeat(180))).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});

describe("lineMatcher", () => {
  it("matches plain text with or without case", () => {
    expect(
      lineMatcher({
        pattern: "Todo",
        regex: false,
        caseSensitive: false,
      })("a TODO"),
    ).toBe(true);
    expect(
      lineMatcher({
        pattern: "Todo",
        regex: false,
        caseSensitive: true,
      })("a TODO"),
    ).toBe(false);
  });

  it("matches regular expressions and reports invalid ones", () => {
    const matcher = lineMatcher({
      pattern: "^\\d{4}-",
      regex: true,
      caseSensitive: false,
    });
    expect(matcher("2026-12-09")).toBe(true);
    expect(matcher("on 2026-12-09")).toBe(false);
    expect(() =>
      lineMatcher({ pattern: "(", regex: true, caseSensitive: false }),
    ).toThrow(/not a valid regular expression/);
  });
});
