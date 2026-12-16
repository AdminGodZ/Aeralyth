import { BlobReader, TextWriter, ZipReader } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";
import { directZip } from "@/features/archive/direct-zip";

it("streams a readable ZIP before close and commits only after all entries finish", async () => {
  const bytes: Uint8Array<ArrayBuffer>[] = [];
  const output = {
    write: async (data: Uint8Array<ArrayBuffer>) => {
      bytes.push(data);
    },
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  const archive = directZip(output);
  await archive.zipWriter.add("root/", undefined, { directory: true });
  expect(bytes.length).toBeGreaterThan(0);
  const text = "hello vault".repeat(60000);
  await archive.zipWriter.add("root/ä.txt", new Blob([text]).stream(), {
    level: 0,
  });
  expect(bytes.length).toBeGreaterThan(1);
  expect(output.close).not.toHaveBeenCalled();
  await archive.close();
  expect(output.close).toHaveBeenCalledOnce();
  const reader = new ZipReader(new BlobReader(new Blob(bytes)));
  const entries = await reader.getEntries();
  const file = entries[1];
  if (!file || file.directory || !("getData" in file))
    throw new Error("Missing ZIP entry.");
  expect(file.filename).toBe("root/ä.txt");
  expect(await file.getData(new TextWriter(), { checkSignature: true })).toBe(
    text,
  );
  await reader.close();
});

it("aborts partial output on lock or cancellation", async () => {
  const signal = new AbortController();
  const output = {
    write: async () => {},
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  const archive = directZip(output, signal.signal);
  await archive.zipWriter.add("root/", undefined, { directory: true });
  signal.abort();
  await archive.discard();
  expect(output.abort).toHaveBeenCalledOnce();
  expect(output.close).not.toHaveBeenCalled();
});
