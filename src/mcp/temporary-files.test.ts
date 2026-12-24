import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeLeftovers, TemporaryFiles } from "@/mcp/temporary-files";

let root: string;
let downloads: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "aeralyth-test-"));
  downloads = path.join(root, "downloads");
  await mkdir(downloads);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The id of a process that has ended. */
function endedProcess(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

/** The folder of this process's files, made to look like another's. */
async function folderOf(files: TemporaryFiles, pid: number): Promise<string> {
  const copy = files.createFolder();
  await writeFile(path.join(copy, "item"), "decrypted");
  const own = path.dirname(copy);
  const name = path
    .basename(own)
    .replace(`-mcp-${process.pid}-`, `-mcp-${pid}-`);
  const { rename } = await import("node:fs/promises");
  await rename(own, path.join(root, name));
  return path.join(root, name);
}

describe("TemporaryFiles", () => {
  it("removes copies and partial downloads at once, and starts no more", async () => {
    const files = new TemporaryFiles(root);
    const copy = files.createFolder();
    await mkdir(path.join(copy, "item"));
    await writeFile(path.join(copy, "item", "a.txt"), "decrypted");
    const partial = files.startPartial(downloads);
    await writeFile(partial, "decrypted");
    const done = files.startPartial(downloads);
    await writeFile(path.join(downloads, "done.txt"), "complete");
    files.endPartial(done);
    if (process.platform !== "win32") {
      expect((await stat(path.dirname(copy))).mode & 0o777).toBe(0o700);
    }

    files.removeAllNow();
    expect(await readdir(root)).toEqual(["downloads"]);
    expect(await readdir(downloads)).toEqual(["done.txt"]);
    expect(() => files.createFolder()).toThrow(/stopping/u);
    expect(() => files.startPartial(downloads)).toThrow(/stopping/u);
  });

  it("goes on when the system has cleared the temporary folder", async () => {
    const files = new TemporaryFiles(root);
    await rm(path.dirname(files.createFolder()), { recursive: true });
    expect(existsSync(files.createFolder())).toBe(true);
    files.endPartial(files.startPartial(downloads));
    files.removeAllNow();
  });
});

describe("removeLeftovers", () => {
  it("removes what a killed process left, also beside its downloads", async () => {
    const pid = endedProcess();
    const partial = path.join(
      downloads,
      `.aeralyth-${pid}-0123456789abcdef.partial`,
    );
    await writeFile(partial, "decrypted");
    await writeFile(path.join(downloads, "keep.txt"), "mine");
    const folder = await folderOf(new TemporaryFiles(root), pid);
    await writeFile(
      path.join(folder, "partial-downloads"),
      [
        JSON.stringify(partial),
        // Only partial downloads of that process are removed.
        JSON.stringify(path.join(downloads, "keep.txt")),
        '"/cut of',
      ].join("\n"),
    );
    await removeLeftovers(root);
    expect(await readdir(root)).toEqual(["downloads"]);
    expect(await readdir(downloads)).toEqual(["keep.txt"]);
  });

  it("leaves the files of a running process alone", async () => {
    const other = await folderOf(new TemporaryFiles(root), process.ppid);
    await removeLeftovers(root);
    expect(existsSync(path.join(other))).toBe(true);
  });

  it("removes folders of earlier versions once nobody can use them", async () => {
    const [old, recent] = ["aeralyth-copy-abc123", "aeralyth-copy-def456"];
    for (const name of [old, recent]) {
      await mkdir(path.join(root, name));
      await writeFile(path.join(root, name, "item"), "decrypted");
    }
    const threeDaysAgo = Date.now() / 1000 - 3 * 24 * 60 * 60;
    await utimes(path.join(root, old), threeDaysAgo, threeDaysAgo);
    await mkdir(path.join(root, "aeralyth-mcp-e2e-abc123"));
    await symlink(downloads, path.join(root, "aeralyth-mcp-1-0-abc123"));
    await removeLeftovers(root);
    expect((await readdir(root)).sort()).toEqual([
      recent,
      "aeralyth-mcp-1-0-abc123",
      "aeralyth-mcp-e2e-abc123",
      "downloads",
    ]);
  });
});
