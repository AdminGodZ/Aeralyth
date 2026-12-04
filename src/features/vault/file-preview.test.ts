import { afterEach, describe, expect, it, vi } from "vitest";

import {
  copyFileToClipboard,
  copyKindOf,
  MAX_COPY_BYTES,
} from "@/features/vault/copy-to-clipboard";
import {
  canPreview,
  MAX_PREVIEW_BYTES,
  previewBlobType,
  previewKindOf,
} from "@/features/vault/file-preview";

describe("previewKindOf", () => {
  it.each([
    ["photo.HEIC", "image/heic", "image"],
    ["clip.bin", "video/mp4", "video"],
    ["song", "audio/mpeg", "audio"],
    ["scan", "application/pdf", "pdf"],
    ["data", "application/json; charset=utf-8", "text"],
    ["page.html", "text/html", "text"],
  ])("reads %s (%s) by its media type", (name, mime, kind) => {
    expect(previewKindOf(name, mime)).toBe(kind);
  });

  it.each([
    ["Holiday.JPG", "image"],
    ["talk.webm", "video"],
    ["memo.m4a", "audio"],
    ["Contract.PDF", "pdf"],
    ["main.rs", "text"],
    ["notes.md", "text"],
    ["Dockerfile", "text"],
    [".gitignore", "text"],
  ])("falls back to the extension of %s", (name, kind) => {
    expect(previewKindOf(name, null)).toBe(kind);
    expect(previewKindOf(name, "application/octet-stream")).toBe(kind);
  });

  it("leaves other files to download", () => {
    expect(previewKindOf("archive.zip", "application/zip")).toBeNull();
    expect(previewKindOf("setup.exe", null)).toBeNull();
    expect(previewKindOf("pdf", null)).toBeNull();
  });
});

describe("preview limits and blob types", () => {
  it("stops previewing past each kind's limit", () => {
    expect(canPreview("text", MAX_PREVIEW_BYTES.text)).toBe(true);
    expect(canPreview("text", MAX_PREVIEW_BYTES.text + 1)).toBe(false);
    expect(canPreview(null, 1)).toBe(false);
  });

  it("renders text as plain text and PDFs in the viewer", () => {
    expect(previewBlobType("text", "text/html")).toBe(
      "text/plain;charset=utf-8",
    );
    expect(previewBlobType("text", "image/svg+xml")).toBe(
      "text/plain;charset=utf-8",
    );
    expect(previewBlobType("pdf", null)).toBe("application/pdf");
    expect(previewBlobType("video", "video/webm")).toBe("video/webm");
  });
});

describe("copying to the clipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("copies only images and text within their limits", () => {
    expect(copyKindOf("image", MAX_COPY_BYTES.image)).toBe("image");
    expect(copyKindOf("image", MAX_COPY_BYTES.image + 1)).toBeNull();
    expect(copyKindOf("text", 10)).toBe("text");
    expect(copyKindOf("pdf", 10)).toBeNull();
    expect(copyKindOf("video", 10)).toBeNull();
    expect(copyKindOf(null, 10)).toBeNull();
  });

  it("writes the clipboard item at once and fills it when the file is read", async () => {
    const written: Array<Record<string, Promise<Blob>>> = [];
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly items: Record<string, Promise<Blob>>) {
          written.push(items);
        }
      },
    );
    const write = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { write } });
    let finishReading: (blob: Blob) => void = () => {};
    const reading = new Promise<Blob>((resolve) => {
      finishReading = resolve;
    });

    const copying = copyFileToClipboard("text", reading);
    // Safari needs write() inside the gesture, before the file is ready.
    expect(write).toHaveBeenCalledTimes(1);
    finishReading(new Blob(["hello"], { type: "text/markdown" }));
    await copying;

    const text = await written[0]["text/plain"];
    expect(text.type).toBe("text/plain");
    expect(await text.text()).toBe("hello");
  });

  it("passes a PNG through untouched", async () => {
    const written: Array<Record<string, Promise<Blob>>> = [];
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(items: Record<string, Promise<Blob>>) {
          written.push(items);
        }
      },
    );
    vi.stubGlobal("navigator", {
      clipboard: { write: vi.fn().mockResolvedValue(undefined) },
    });
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], {
      type: "image/png",
    });

    await copyFileToClipboard("image", Promise.resolve(png));

    expect(await written[0]["image/png"]).toBe(png);
  });

  it("explains when the browser cannot write to the clipboard", async () => {
    vi.stubGlobal("navigator", {});
    await expect(
      copyFileToClipboard("text", Promise.resolve(new Blob(["x"]))),
    ).rejects.toThrow("This browser cannot copy files to the clipboard.");
  });
});
