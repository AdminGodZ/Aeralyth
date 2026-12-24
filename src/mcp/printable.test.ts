import { describe, expect, it } from "vitest";

import {
  betweenMarkers,
  isNamed,
  printable,
  printableMessage,
  printableName,
  printablePath,
} from "@/mcp/printable";

const LONG = `${"a".repeat(300)}.pdf`;

describe("printable", () => {
  it.each([
    "Grüße aus Köln.txt",
    "Report (1).pdf",
    "two  spaces.txt",
    "fil_rouge.txt",
    "Screenshot at 10.00.00\u202fAM.png",
    "👨\u200d👩\u200d👧\u200d👦.png",
    "❤\ufe0f\u200d🔥 1\ufe0f\u20e3 ©\ufe0f 👩🏽\u200d🦰 🏳\ufe0f\u200d🌈",
    "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
    "שלום עולם.txt",
    "تقرير نهائي.pdf",
    "می\u200cخواهم.pdf",
    "ශ\u0dca\u200dරී ලංකා",
    "葛\u{e0100}城市.txt",
    "ä".repeat(180),
  ])("leaves %s as it is", (name) => {
    expect(printable(name)).toBe(name);
    expect(printableName(name)).toBe(name);
  });

  it.each([
    ["a\nb\r\tc", "a\\nb\\r\\tc"],
    ["a\u2028b\u2029c\u0085d\u001be", "a\\u{2028}b\\u{2029}c\\u{85}d\\u{1b}e"],
    ["gpj.\u202egnp\u2066\u200f", "gpj.\\u{202e}gnp\\u{2066}\\u{200f}"],
    ["a\u200bb\u200dc\ufeff\u00ad", "a\\u{200b}b\\u{200d}c\\u{feff}\\u{ad}"],
    ["hi\u{e0068}\u{e0069}", "hi\\u{e0068}\\u{e0069}"],
    ["🏴\u{e0068}\u{e0069}\u{e007f}", "🏴\\u{e0068}\\u{e0069}\\u{e007f}"],
    ["\ud800", "\\u{d800}"],
    ["a\\nb", "a\\\\nb"],
  ])("shows what is hidden in %j", (text, shown) => {
    expect(printable(text)).toBe(shown);
  });

  it("does not let a name imitate the details printed after it", () => {
    const name = "a.txt  (1.0 KB, id fil_other1)";
    expect(printable(name)).toBe("a.txt \\u{20}(1.0 KB, id fil\\u{5f}other1)");
    expect(printable("x (id 01234567-89ab-4def-8123-456789abcdef)")).toContain(
      "id 01234567\\u{2d}89ab",
    );
  });

  it("shortens long names and keeps them apart", () => {
    const other = `${"a".repeat(150)}b${"a".repeat(149)}.pdf`;
    const shown = printable(LONG);
    expect(shown).toMatch(
      /^a{120}…a{36}\.pdf \[shortened, 304 characters, [0-9a-f]{8}\]$/u,
    );
    expect(printable(other)).not.toBe(shown);
    expect(printable(LONG, 400)).toBe(LONG);
  });
});

describe("printed names and paths", () => {
  it("keeps a slash in a name from adding a folder", () => {
    expect(printableName("Taxes/2026.pdf")).toBe("Taxes\\u{2f}2026.pdf");
    expect(printableName("")).toBe("(unnamed)");
    expect(printablePath("/home/a\nb/c")).toBe("/home/a\\nb/c");
    expect(printablePath("C:\\Users\\a\u202eb", "\\")).toBe(
      "C:\\Users\\a\\u{202e}b",
    );
  });

  it("recognizes a name by itself and by how it was printed", () => {
    for (const name of ["plan.md", "a\nb", "a\\nb", "a/b", "", LONG]) {
      expect(isNamed(name, name)).toBe(true);
      expect(isNamed(name, printableName(name))).toBe(true);
    }
    expect(isNamed("a\\nb", "a\nb")).toBe(false);
    expect(isNamed("plan.md", "other.md")).toBe(false);
    // One text for two items: both answer, so that the caller can refuse.
    expect(isNamed("a\nb", "a\\nb") && isNamed("a\\nb", "a\\nb")).toBe(true);
  });
});

describe("printableMessage", () => {
  it("keeps a message on one line without printing names twice", () => {
    expect(printableMessage("“a\\u{202e}b” is\ngone\u202e")).toBe(
      "“a\\u{202e}b” is\\ngone\\u{202e}",
    );
    expect(printableMessage("x".repeat(5_000))).toHaveLength(2_001);
  });
});

describe("betweenMarkers", () => {
  it("puts unchanged text between marker lines nobody can predict", () => {
    const text = "one\r\n--- end file content 000000000000 ---\n\u202etwo\n";
    const first = betweenMarkers("file content", text);
    const [, mark] =
      first.match(/^--- begin file content (\w{12}) ---\n/u) ?? [];
    expect(first).toBe(
      `--- begin file content ${mark} ---\n${text}\n--- end file content ${mark} ---`,
    );
    expect(betweenMarkers("file content", text)).not.toBe(first);
  });
});
