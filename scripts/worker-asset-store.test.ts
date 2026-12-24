import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  archivedWorkerAssets,
  archiveViolations,
  publishWorkerAsset,
  readSuperseded,
  restoreWorkerAssets,
  retireWorkerAssets,
} from "./worker-asset-store.mjs";

const temporaryRoots: string[] = [];

async function temporaryRoot() {
  const root = await mkdtemp(resolve(tmpdir(), "aeralyth-worker-release-"));
  temporaryRoots.push(root);
  return root;
}

function name(bytes: Buffer, prefix = "vault", extension = "worker.js") {
  return `${prefix}.${createHash("sha256").update(bytes).digest("hex")}.${extension}`;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("immutable worker release archive", () => {
  it("serves the exact A worker and its WASM on a fresh B image without a builder cache", async () => {
    const buildA = await temporaryRoot();
    const workerA = Buffer.from('self.postMessage("protocol-A");');
    const wasmA = Buffer.from("version-A-wasm");
    await publishWorkerAsset(buildA, name(workerA), workerA);
    await publishWorkerAsset(buildA, name(wasmA, "zip-module", "wasm"), wasmA);

    // Only the checked-in archive crosses the release boundary. There is no
    // public directory, HTTP cache, image layer, or previous builder state.
    const buildB = await temporaryRoot();
    await cp(resolve(buildA, "deployment"), resolve(buildB, "deployment"), {
      recursive: true,
    });
    await restoreWorkerAssets(buildB);
    const workerB = Buffer.from('self.postMessage("protocol-B");');
    await publishWorkerAsset(buildB, name(workerB), workerB);
    expect(
      await readFile(resolve(buildB, "public/workers", name(workerA))),
    ).toEqual(workerA);
    expect(
      await readFile(resolve(buildB, "public/workers", name(workerB))),
    ).toEqual(workerB);
    expect(
      await readFile(
        resolve(buildB, "public/workers", name(wasmA, "zip-module", "wasm")),
      ),
    ).toEqual(wasmA);
  });

  it("refuses bytes that do not match the requested hash", async () => {
    const root = await temporaryRoot();
    await expect(
      publishWorkerAsset(root, name(Buffer.from("old")), Buffer.from("new")),
    ).rejects.toThrow("immutable name");
  });

  it("rejects a corrupted archive instead of serving a mismatched protocol", async () => {
    const root = await temporaryRoot();
    const bytes = Buffer.from("worker");
    await publishWorkerAsset(root, name(bytes), bytes);
    await writeFile(
      resolve(root, "deployment/worker-assets", `${name(bytes)}.gz`),
      "broken",
    );
    await expect(restoreWorkerAssets(root)).rejects.toThrow();
  });

  it("keeps archived bytes stable across repeated builds", async () => {
    const root = await temporaryRoot();
    const bytes = Buffer.from("worker");
    await publishWorkerAsset(root, name(bytes), bytes);
    const path = resolve(root, "deployment/worker-assets", `${name(bytes)}.gz`);
    const first = await readFile(path);
    await publishWorkerAsset(root, name(bytes), bytes);
    expect(await readFile(path)).toEqual(first);
  });
});

/** Builds a release whose only worker has this content. */
async function release(root: string, content: string, today: string) {
  const bytes = Buffer.from(content);
  await publishWorkerAsset(root, name(bytes), bytes);
  await mkdir(resolve(root, "src/generated"), { recursive: true });
  await writeFile(
    resolve(root, "src/generated/worker-assets.ts"),
    `export const VAULT_WORKER_URL =\n  "/workers/${name(bytes)}";\n`,
  );
  await writeFile(resolve(root, "src/generated/zip-assets.ts"), "");
  await retireWorkerAssets(root, today);
  return name(bytes);
}

describe("retired workers", () => {
  it("keeps a replaced worker for a session and the time a release takes", async () => {
    const root = await temporaryRoot();
    const first = await release(root, "1", "2026-01-01");
    const second = await release(root, "2", "2026-02-01");
    expect(await readSuperseded(root)).toEqual({ [first]: "2026-02-01" });

    // However long the second one was current, tabs with it may be new.
    const third = await release(root, "3", "2026-03-10");
    expect(await archivedWorkerAssets(root)).toEqual(
      [first, second, third].sort(),
    );
    const fourth = await release(root, "4", "2026-03-11");
    expect(await archivedWorkerAssets(root)).toEqual(
      [second, third, fourth].sort(),
    );
    await expect(
      readFile(resolve(root, "public/workers", first)),
    ).rejects.toThrow("ENOENT");
    // The date stays as the reason the file is gone.
    expect(await readSuperseded(root)).toEqual({
      [first]: "2026-02-01",
      [second]: "2026-03-10",
      [third]: "2026-03-11",
    });
  });

  it("builds the same archive from the same commit at any later time", async () => {
    const root = await temporaryRoot();
    const first = await release(root, "1", "2026-01-01");
    const second = await release(root, "2", "2026-01-02");
    const list = await readSuperseded(root);
    await release(root, "2", "2027-01-01");
    expect(await archivedWorkerAssets(root)).toEqual([first, second].sort());
    expect(await readSuperseded(root)).toEqual(list);
  });

  it("treats a worker that is current again as never replaced", async () => {
    const root = await temporaryRoot();
    const first = await release(root, "1", "2026-01-01");
    const second = await release(root, "2", "2026-01-02");
    await release(root, "1", "2026-01-03");
    expect(await archivedWorkerAssets(root)).toEqual([first, second].sort());
    expect(await readSuperseded(root)).toEqual({ [second]: "2026-01-03" });
  });
});

describe("comparing the archive with the released one", () => {
  const released = {
    base: { old: "a", recent: "b", current: "c" },
    baseSuperseded: { old: "2026-01-01", recent: "2026-02-20" },
    current: ["next"],
    now: Date.parse("2026-03-01T12:00:00Z"),
  };
  const change = {
    ...released,
    head: { recent: "b", current: "c", next: "d" },
    headSuperseded: {
      old: "2026-01-01",
      recent: "2026-02-20",
      current: "2026-03-01",
    },
  };

  it("accepts a new current worker and dropping what is old enough", () => {
    expect(archiveViolations(change)).toEqual([]);
    // Before the list existed, the new one says when each was replaced.
    expect(archiveViolations({ ...change, baseSuperseded: null })).toEqual([]);
    // A release that took longer than planned may move its day.
    const later = { ...change.headSuperseded, recent: "2026-02-28" };
    expect(archiveViolations({ ...change, headSuperseded: later })).toEqual([]);
  });

  it.each([
    [
      "drops a recent worker",
      { head: { current: "c", next: "d" } },
      "recent was removed",
    ],
    [
      "drops the worker of the running release",
      { head: { recent: "b", next: "d" } },
      "current was removed",
    ],
    [
      "changes a file",
      { head: { ...change.head, recent: "x" } },
      "recent changed",
    ],
    [
      "adds a file that the build does not produce",
      { head: { ...change.head, other: "e" } },
      "other is new",
    ],
    [
      "moves a date back",
      { headSuperseded: { ...change.headSuperseded, recent: "2026-01-02" } },
      "the date of recent is earlier",
    ],
    [
      "dates back what it replaces",
      { headSuperseded: { ...change.headSuperseded, current: "2026-02-20" } },
      "current is replaced now",
    ],
    [
      "leaves out a date",
      { headSuperseded: { old: "2026-01-01", recent: "2026-02-20" } },
      "current has no date",
    ],
  ])("reports a change that %s", (_, difference, message) => {
    expect(
      archiveViolations({ ...change, ...difference }).join("\n"),
    ).toContain(message);
  });
});
