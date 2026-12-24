import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  collectLocalSelections,
  guessMimeType,
  localNameFor,
  localNamesFor,
  writeStreamAtomically,
} from "@/mcp/local-files";
import {
  decodeEditableText,
  decodeText,
  isUtf8,
  joinVaultPath,
  splitVaultPath,
} from "@/mcp/operations";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "aeralyth-mcp-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });
}

describe("vault paths", () => {
  it("splits absolute paths and treats / as the root", () => {
    expect(splitVaultPath("/")).toEqual([]);
    expect(splitVaultPath("")).toEqual([]);
    expect(splitVaultPath("/Documents//Reports/")).toEqual([
      "Documents",
      "Reports",
    ]);
    expect(joinVaultPath("/", "a")).toBe("/a");
    expect(joinVaultPath("/a", "b")).toBe("/a/b");
    expect(joinVaultPath(null, "b")).toBeNull();
  });

  it("composes decomposed names and refuses relative segments", () => {
    expect(splitVaultPath("/Café")).toEqual(["Café"]);
    expect(() => splitVaultPath("/a/../b")).toThrow(/not supported/);
    expect(() => splitVaultPath("./a")).toThrow(/not supported/);
  });
});

describe("decodeText", () => {
  it("decodes UTF-8 and holds back a character cut in half", () => {
    const bytes = new TextEncoder().encode("grüß");
    expect(decodeText(bytes)).toBe("grüß");
    expect(decodeText(bytes.subarray(0, bytes.length - 1))).toBe("grü");
  });

  it("treats NUL bytes and mostly invalid UTF-8 as binary", () => {
    expect(decodeText(new Uint8Array([0x25, 0x50, 0x00, 0x01]))).toBeNull();
    expect(decodeText(new Uint8Array(200).fill(0xff))).toBeNull();
  });
});

describe("decodeEditableText", () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  it("gives back text that saves as the same bytes", () => {
    for (const text of [
      "grüß 👋\r\n",
      "",
      "a real \uFFFD stays",
      "\uFFFD".repeat(50),
    ]) {
      expect(decodeEditableText(encode(text), "a.txt")).toEqual({
        byteOrderMark: "",
        text,
      });
    }
  });

  it("keeps a byte order mark apart from the text", () => {
    const { byteOrderMark, text } = decodeEditableText(
      encode("\uFEFFName;Größe"),
      "a.csv",
    );
    expect(text).toBe("Name;Größe");
    expect(encode(byteOrderMark + text)).toEqual(encode("\uFEFFName;Größe"));
  });

  it("refuses text in another encoding, which reading still shows", () => {
    const windows1252 = new Uint8Array([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72]);
    expect(decodeText(windows1252)).toBe("M\uFFFDller");
    expect(() => decodeEditableText(windows1252, "Kunden.csv")).toThrow(
      /^Kunden\.csv is not saved as UTF-8/,
    );
    // Reading holds a cut-off character back; an edit would drop it.
    const cut = encode("grüß").subarray(0, -1);
    expect(isUtf8(windows1252)).toBe(false);
    expect(isUtf8(cut)).toBe(true);
    expect(() => decodeEditableText(cut, "a.txt")).toThrow(
      /not saved as UTF-8/,
    );
  });

  it("refuses binary files", () => {
    for (const bytes of [
      new Uint8Array([0x25, 0x50, 0x00, 0x01]),
      new Uint8Array(200).fill(0xff),
    ]) {
      expect(() => decodeEditableText(bytes, "a.bin")).toThrow(
        "a.bin is not a text file.",
      );
    }
  });
});

describe("local files", () => {
  it("names and types files safely", () => {
    expect(localNameFor("a/b\\c")).toBe("a_b_c");
    expect(localNameFor("..")).toBe("_");
    expect(localNameFor("  ")).toBe("_");
    expect(localNameFor(" Q3 report (final).pdf ")).toBe(
      "Q3 report (final).pdf",
    );
    expect(guessMimeType("Report.PDF")).toBe("application/pdf");
    expect(guessMimeType("unknown.xyz")).toBe("");
  });

  it("does not write a name that hides the file or has a meaning", () => {
    for (const [name, local] of [
      [".zshrc", "_.zshrc"],
      [" .zshrc", "_.zshrc"],
      ["\u200b.zshrc", "_\u200b.zshrc"],
      [".\u200czshrc", "_.\u200czshrc"],
      ["...", "_..."],
      ["a\nb\u001b[2Jc", "a_b_[2Jc"],
      ["notes.txt", "notes.txt"],
      ["con.txt", "con.txt"],
    ]) {
      expect(localNameFor(name, { platform: "linux" })).toBe(local);
    }
    for (const [name, local] of [
      ["con.txt", "_con.txt"],
      ["NUL", "_NUL"],
      ["com1 .log", "_com1 .log"],
      ["desktop.ini", "_desktop.ini"],
      ["notes.txt:stream", "notes.txt_stream"],
      ["report. .", "report_"],
      ["console.txt", "console.txt"],
    ]) {
      expect(localNameFor(name, { platform: "win32" })).toBe(local);
    }
    expect(localNameFor(".env", { keeps: (name) => name === ".env" })).toBe(
      ".env",
    );
  });

  it("gives an item that is renamed a name no other item has", () => {
    expect(localNamesFor([".env", "_.env", "__.ENV", "a.txt", ".Env"])).toEqual(
      ["___.env", "_.env", "__.ENV", "a.txt", "____.Env"],
    );
  });

  it("collects a folder below its own name and skips .git", async () => {
    const root = path.join(directory, "project");
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, ".git"), { recursive: true });
    await writeFile(path.join(root, "README.md"), "hello");
    await writeFile(path.join(root, "src", "main.ts"), "export {}");
    await writeFile(path.join(root, ".git", "HEAD"), "ref");

    const { selections, isDirectory } = await collectLocalSelections(root, {
      maxFiles: 10,
    });

    expect(isDirectory).toBe(true);
    expect(selections.map((item) => item.relativePath).sort()).toEqual([
      "project/README.md",
      "project/src/main.ts",
    ]);
    const readme = selections.find((item) =>
      item.relativePath.endsWith("README.md"),
    );
    expect(readme?.file.type).toBe("text/markdown");
    expect(await readme?.file.text()).toBe("hello");
  });

  it("refuses folders with more files than allowed", async () => {
    await writeFile(path.join(directory, "a"), "1");
    await writeFile(path.join(directory, "b"), "2");
    await expect(
      collectLocalSelections(directory, { maxFiles: 1 }),
    ).rejects.toThrow(/more than 1 files/);
  });

  it("writes downloads atomically and keeps existing files unless told", async () => {
    const target = path.join(directory, "nested", "out.txt");
    await writeStreamAtomically(target, streamOf("one ", "two"), {
      overwrite: false,
    });
    expect(await readFile(target, "utf8")).toBe("one two");

    await expect(
      writeStreamAtomically(target, streamOf("three"), { overwrite: false }),
    ).rejects.toThrow(/already exists/);
    await writeStreamAtomically(target, streamOf("three"), { overwrite: true });
    expect(await readFile(target, "utf8")).toBe("three");

    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        controller.error(new Error("network lost"));
      },
    });
    await expect(
      writeStreamAtomically(target, failing, { overwrite: true }),
    ).rejects.toThrow(/network lost/);
    expect(await readFile(target, "utf8")).toBe("three");
    expect(await readdir(path.dirname(target))).toEqual(["out.txt"]);
  });

  it.skipIf(process.platform === "win32")(
    "makes new files and folders private and keeps the mode of others",
    async () => {
      const folder = path.join(directory, "new", "folder");
      const target = path.join(folder, "out.txt");
      const modeOf = async (file: string) => (await stat(file)).mode & 0o777;
      await writeStreamAtomically(target, streamOf("one"), {
        overwrite: false,
      });
      expect(await modeOf(path.join(directory, "new"))).toBe(0o700);
      expect(await modeOf(folder)).toBe(0o700);
      expect(await modeOf(target)).toBe(0o600);

      await chmod(target, 0o644);
      await chmod(folder, 0o755);
      await writeStreamAtomically(target, streamOf("two"), {
        overwrite: true,
      });
      expect(await modeOf(target)).toBe(0o644);
      expect(await modeOf(folder)).toBe(0o755);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "marks downloads for macOS, and nothing else",
    async () => {
      const names = Array.from({ length: 20 }, (_, index) => `${index}.txt`);
      await Promise.all(
        names.map((name) =>
          writeStreamAtomically(path.join(directory, name), streamOf(name), {
            overwrite: false,
            markAsDownload: true,
          }),
        ),
      );
      const plain = path.join(directory, "plain.txt");
      await writeStreamAtomically(plain, streamOf("x"), { overwrite: false });
      const attributes = (file: string) =>
        execFileSync("/usr/bin/xattr", ["-l", file], { encoding: "utf8" });
      for (const name of names) {
        expect(attributes(path.join(directory, name))).toMatch(
          /com\.apple\.quarantine: 0081;[0-9a-f]+;Aeralyth;/u,
        );
      }
      expect(attributes(plain)).not.toContain("quarantine");
    },
  );
});
