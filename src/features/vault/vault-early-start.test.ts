import { afterEach, describe, expect, it, vi } from "vitest";

import {
  takeEarlyUnlockMaterial,
  takeEarlyVaultWorker,
  VAULT_EARLY_START_SCRIPT,
} from "@/features/vault/vault-early-start";
import { VAULT_RESUME_STORAGE_KEY } from "@/features/vault/vault-session";
import { VAULT_WORKER_URL } from "@/generated/worker-assets";

type Start = NonNullable<Window["__aeralythVaultEarlyStart"]>;

function page(start?: Start) {
  vi.stubGlobal("window", { __aeralythVaultEarlyStart: start });
}

function fakeWorker() {
  return { terminate: vi.fn() } as unknown as Worker;
}

/** Runs the inline script in a stand-in for the browser's globals. */
function runScript(stored: string | null) {
  const workers: Array<{ url: string; options: unknown }> = [];
  const fetched: string[] = [];
  const window: { __aeralythVaultEarlyStart?: Start } = {};
  const storage = { getItem: (key: string) => (key ? stored : null) };
  class FakeWorker {
    constructor(url: string, options: unknown) {
      workers.push({ url, options });
    }
    addEventListener() {}
  }
  const fetch = (url: string) => {
    fetched.push(url);
    return Promise.resolve(new Response("{}"));
  };
  new Function(
    "window",
    "sessionStorage",
    "localStorage",
    "Worker",
    "fetch",
    VAULT_EARLY_START_SCRIPT,
  )(window, storage, storage, FakeWorker, fetch);
  return { window, workers, fetched };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the inline early-start script", () => {
  it("does nothing in a browser that holds no resume marker", () => {
    const { window, workers, fetched } = runScript(null);

    expect(window.__aeralythVaultEarlyStart).toBeUndefined();
    expect(workers).toEqual([]);
    expect(fetched).toEqual([]);
  });

  it("starts the worker and the material request when a marker exists", () => {
    const { window, workers, fetched } = runScript("marker");

    expect(VAULT_EARLY_START_SCRIPT).toContain(VAULT_RESUME_STORAGE_KEY);
    expect(fetched).toEqual(["/api/vault/unlock-material"]);
    // The same URL, type and name the vault client would use itself.
    expect(workers).toEqual([
      {
        url: VAULT_WORKER_URL,
        options: { type: "module", name: "aeralyth-vault" },
      },
    ]);
    expect(window.__aeralythVaultEarlyStart?.worker).toBeDefined();
    expect(window.__aeralythVaultEarlyStart?.material).toBeInstanceOf(Promise);
  });
});

describe("takeEarlyVaultWorker", () => {
  it("hands the worker out once", () => {
    const worker = fakeWorker();
    page({ at: Date.now(), worker });

    expect(takeEarlyVaultWorker()).toBe(worker);
    expect(takeEarlyVaultWorker()).toBeNull();
  });

  it("discards a worker that failed to load or waited too long", () => {
    const failed = fakeWorker();
    page({ at: Date.now(), worker: failed, workerFailed: true });
    expect(takeEarlyVaultWorker()).toBeNull();
    expect(failed.terminate).toHaveBeenCalled();

    const old = fakeWorker();
    page({ at: Date.now() - 121_000, worker: old });
    expect(takeEarlyVaultWorker()).toBeNull();
    expect(old.terminate).toHaveBeenCalled();
  });

  it("returns nothing when the page started nothing", () => {
    page(undefined);
    expect(takeEarlyVaultWorker()).toBeNull();
  });
});

describe("takeEarlyUnlockMaterial", () => {
  it("hands the material out once", async () => {
    page({
      at: Date.now(),
      material: Promise.resolve(Response.json({ generationId: "gen_1" })),
    });

    expect(await takeEarlyUnlockMaterial()).toEqual({ generationId: "gen_1" });
    expect(await takeEarlyUnlockMaterial()).toBeNull();
  });

  it("leaves a failed, rejected or stale request to the usual path", async () => {
    page({
      at: Date.now(),
      material: Promise.resolve(new Response("", { status: 401 })),
    });
    expect(await takeEarlyUnlockMaterial()).toBeNull();

    const rejected = Promise.reject(new Error("offline"));
    rejected.catch(() => undefined);
    page({ at: Date.now(), material: rejected });
    expect(await takeEarlyUnlockMaterial()).toBeNull();

    page({
      at: Date.now() - 31_000,
      material: Promise.resolve(Response.json({})),
    });
    expect(await takeEarlyUnlockMaterial()).toBeNull();
  });
});
