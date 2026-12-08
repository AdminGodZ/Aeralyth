import { describe, expect, it } from "vitest";
import { previewKindOf } from "@/features/vault/file-preview";
import {
  DEFAULT_NEW_ITEM_NAME,
  MAX_NEW_TEXT_FILE_BYTES,
  newTextFile,
  newTextFileSizeError,
  textFileType,
} from "@/features/vault/new-item";
import { getSiblingConflict } from "@/features/vault/rename-dialog";
import { getItemNameError } from "@/features/vault/vault-rename";

describe("new items", () => {
  it("offers default names that are valid item names", () => {
    expect(getItemNameError(DEFAULT_NEW_ITEM_NAME.folder)).toBeNull();
    expect(getItemNameError(DEFAULT_NEW_ITEM_NAME.text)).toBeNull();
  });

  it("stores typed text with a text type, whatever the extension", () => {
    expect(textFileType("notes.md")).toBe("text/markdown;charset=utf-8");
    expect(textFileType("data.JSON")).toBe("application/json");
    expect(textFileType("todo.txt")).toBe("text/plain;charset=utf-8");
    expect(textFileType("Makefile")).toBe("text/plain;charset=utf-8");
    expect(textFileType("archive.zip")).toBe("text/plain;charset=utf-8");
    expect(textFileType(".env")).toBe("text/plain;charset=utf-8");
  });

  it("writes the content as UTF-8 that opens in the text preview", async () => {
    const file = newTextFile("grüße.md", "# Grüße\n");
    expect(file.name).toBe("grüße.md");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(
      new TextEncoder().encode("# Grüße\n"),
    );
    expect(previewKindOf(file.name, file.type)).toBe("text");
    expect(previewKindOf("Untitled.txt", textFileType("Untitled.txt"))).toBe(
      "text",
    );
  });

  it("allows an empty file and refuses text over 1 MiB", () => {
    expect(newTextFileSizeError("")).toBeNull();
    expect(
      newTextFileSizeError("a".repeat(MAX_NEW_TEXT_FILE_BYTES)),
    ).toBeNull();
    expect(
      newTextFileSizeError("a".repeat(MAX_NEW_TEXT_FILE_BYTES + 1)),
    ).toMatch(/at most 1 MiB/);
    // Bytes, not characters: three-byte characters reach the limit sooner.
    expect(
      newTextFileSizeError("€".repeat(MAX_NEW_TEXT_FILE_BYTES / 3 + 1)),
    ).toMatch(/at most 1 MiB/);
  });

  it("refuses a name already used in the folder, ignoring case", () => {
    expect(getSiblingConflict("New folder", ["new FOLDER", "a.txt"])).toBe(
      "An item named “New folder” is already here.",
    );
    expect(getSiblingConflict("New folder", ["New folder 2"])).toBeNull();
  });
});
