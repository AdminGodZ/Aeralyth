import { describe, expect, it } from "vitest";

import {
  safeFileName,
  splitExtension,
  withoutDisplayControls,
} from "@/features/vault/file-names";

const safe = (name: string, maximum = 240) =>
  safeFileName(name, { maximum, fallback: "download" });

describe("file names", () => {
  it("shows a name in the order it is written", () => {
    expect(withoutDisplayControls("invoice\u202Efdp.exe")).toBe(
      "invoicefdp.exe",
    );
    expect(withoutDisplayControls("\u2067a\u2069\u200Fb\u061C")).toBe("ab");
    // Right-to-left scripts themselves are left alone.
    expect(withoutDisplayControls("תמונה.jpg")).toBe("תמונה.jpg");
  });

  it("replaces what file systems do not take", () => {
    expect(safe('a/b\\c:d*e?f"g<h>i|j.txt')).toBe("a_b_c_d_e_f_g_h_i_j.txt");
    expect(safe("line\nbreak\u0085\u007F.txt")).toBe("line_break__.txt");
    expect(safe("report.pdf. . ")).toBe("report.pdf");
    expect(safe(" .gitignore")).toBe(".gitignore");
  });

  it("does not hand Windows a device name", () => {
    expect(safe("NUL")).toBe("_NUL");
    expect(safe("con.txt")).toBe("_con.txt");
    expect(safe("Com1.tar.gz")).toBe("_Com1.tar.gz");
    expect(safe("lpt\u00B9")).toBe("_lpt\u00B9");
    expect(safe("console.log")).toBe("console.log");
    expect(safe("com10.txt")).toBe("com10.txt");
  });

  it("shortens long names and keeps their extension", () => {
    expect(safe(`${"a".repeat(300)}.pdf`)).toBe(`${"a".repeat(236)}.pdf`);
    expect(safe(`${"a".repeat(7)} ${"b".repeat(9)}.pdf`, 12)).toBe(
      "aaaaaaa.pdf",
    );
    // An emoji takes two units and is not cut in half.
    expect(safe(`${"a".repeat(7)}🙂.pdf`, 12)).toBe("aaaaaaa.pdf");
    expect(safe(`a.${"x".repeat(300)}`)).toHaveLength(240);
  });

  it("falls back when nothing is left", () => {
    for (const name of ["", " ", ".", "..", "\u202E", ". . ."]) {
      expect(safe(name)).toBe("download");
    }
  });

  it("splits the extension off", () => {
    expect(splitExtension("a.b.txt")).toEqual({
      stem: "a.b",
      extension: ".txt",
    });
    expect(splitExtension(".gitignore")).toEqual({
      stem: ".gitignore",
      extension: "",
    });
    expect(splitExtension("README")).toEqual({ stem: "README", extension: "" });
  });
});
