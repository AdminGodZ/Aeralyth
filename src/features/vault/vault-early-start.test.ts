import { afterEach, describe, expect, it, vi } from "vitest";

import type { VaultUnlockMaterial } from "@/features/vault/protocol";
import {
  startVaultForDashboard,
  takeEarlyUnlockMaterial,
  takeEarlyVaultWorker,
  vaultEarlyStartScript,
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

const MATERIAL = {
  formatVersion: 1,
  vaultVersion: 3,
  kdf: { salt: "</script><script>alert(1)</script>" },
} as unknown as VaultUnlockMaterial;

/** Runs the inline script in a stand-in for the browser's globals. */
function runScript(
  stored: string | null,
  material: VaultUnlockMaterial | null = null,
) {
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
    vaultEarlyStartScript(material),
  )(window, storage, storage, FakeWorker, fetch);
  return { window, workers, fetched };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the inline early-start script", () => {
  it("does nothing in a browser that holds no resume marker", () => {
    for (const material of [null, MATERIAL]) {
      const { window, workers, fetched } = runScript(null, material);

      expect(window.__aeralythVaultEarlyStart).toBeUndefined();
      expect(workers).toEqual([]);
      expect(fetched).toEqual([]);
    }
  });

  it("uses the material the page carries instead of asking for it", async () => {
    const { window, workers, fetched } = runScript("marker", MATERIAL);

    expect(fetched).toEqual([]);
    expect(workers).toHaveLength(1);
    page(window.__aeralythVaultEarlyStart);
    expect(await takeEarlyUnlockMaterial()).toEqual(MATERIAL);
    expect(await takeEarlyUnlockMaterial()).toBeNull();
  });

  it("cannot be ended by the material it carries", () => {
    expect(vaultEarlyStartScript(MATERIAL)).not.toContain("<");
  });

  it("starts the worker and the material request when a marker exists", () => {
    const { window, workers, fetched } = runScript("marker");

    expect(vaultEarlyStartScript(null)).toContain(VAULT_RESUME_STORAGE_KEY);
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

describe("startVaultForDashboard", () => {
  function signInPage() {
    const worker = { terminate: vi.fn(), addEventListener: vi.fn() };
    const started: unknown[] = [];
    vi.stubGlobal("window", {});
    vi.stubGlobal(
      "Worker",
      class {
        constructor(url: string, options: unknown) {
          started.push({ url, options });
          // biome-ignore lint/correctness/noConstructorReturn: The test needs to hold the instance.
          return worker;
        }
      },
    );
    return { worker, started };
  }

  it("leaves the dashboard a worker and the material", async () => {
    const { worker, started } = signInPage();
    const dashboard = startVaultForDashboard();

    expect(started).toEqual([
      {
        url: VAULT_WORKER_URL,
        options: { type: "module", name: "aeralyth-vault" },
      },
    ]);
    // It compiles while the sign-in is still on its way.
    expect(takeEarlyVaultWorker()).toBeNull();
    dashboard.handOver(MATERIAL);
    expect(takeEarlyVaultWorker()).toBe(worker);
    expect(await takeEarlyUnlockMaterial()).toBe(MATERIAL);

    // Once the dashboard runs the worker, the sign-in page has no say in it.
    dashboard.discard();
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it("takes both back when the sign-in does not complete", async () => {
    const { worker } = signInPage();
    const dashboard = startVaultForDashboard();
    dashboard.handOver(MATERIAL);
    dashboard.discard();

    expect(worker.terminate).toHaveBeenCalled();
    expect(takeEarlyVaultWorker()).toBeNull();
    expect(await takeEarlyUnlockMaterial()).toBeNull();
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
