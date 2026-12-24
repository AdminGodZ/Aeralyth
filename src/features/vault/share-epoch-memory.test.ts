import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STORAGE_KEY = "aeralyth_share_epochs";

function browserStorage(entries: Map<string, string>) {
  return {
    localStorage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => void entries.set(key, value),
    },
  };
}

/** A page of its own: the module's memory starts empty again. */
async function openPage() {
  vi.resetModules();
  return import("@/features/vault/share-epoch-memory");
}

const at = (shareId: string, epoch: number) => ({ shareId, epoch });

describe("the epochs a device has seen", () => {
  const stored = new Map<string, string>();

  beforeEach(() => {
    stored.clear();
    vi.stubGlobal("window", browserStorage(stored));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("only go up", async () => {
    const page = await openPage();
    page.assertCurrentShareEpochs([at("shr_a", 1), at("shr_b", 4)]);
    page.assertCurrentShareEpochs([at("shr_a", 1)]);
    page.rememberShareEpoch("shr_a", 2);
    page.rememberShareEpoch("shr_a", 1);

    expect(() => page.assertCurrentShareEpochs([at("shr_a", 1)])).toThrow(
      "no longer in use",
    );
    // One that is over spoils the set, and the others are not taken over.
    expect(() =>
      page.assertCurrentShareEpochs([at("shr_b", 9), at("shr_a", 1)]),
    ).toThrow("no longer in use");
    page.assertCurrentShareEpochs([at("shr_a", 2), at("shr_b", 4)]);
    page.assertCurrentShareEpochs([at("shr_a", 3)]);
  });

  it("end with a share that was turned off", async () => {
    const page = await openPage();
    page.rememberEndedShare("shr_a");
    expect(() => page.assertCurrentShareEpochs([at("shr_a", 7)])).toThrow(
      "no longer in use",
    );
  });

  it("last beyond the page and reach other tabs", async () => {
    const [first, second] = [await openPage(), await openPage()];
    second.assertCurrentShareEpochs([at("shr_a", 1)]);
    first.rememberShareEpoch("shr_a", 2);
    first.rememberEndedShare("shr_b");

    for (const page of [second, await openPage()]) {
      for (const over of [at("shr_a", 1), at("shr_b", 1)]) {
        expect(() => page.assertCurrentShareEpochs([over])).toThrow();
      }
      page.assertCurrentShareEpochs([at("shr_a", 2)]);
    }
  });

  it("work without storage and survive unreadable storage", async () => {
    for (const setUp of [
      () => vi.stubGlobal("window", undefined),
      () =>
        vi.stubGlobal("window", {
          get localStorage() {
            throw new Error("Access is denied.");
          },
        }),
      () => {
        stored.set(STORAGE_KEY, "{not json");
        vi.stubGlobal("window", browserStorage(stored));
      },
    ]) {
      setUp();
      const page = await openPage();
      page.rememberShareEpoch("shr_a", 2);
      expect(() => page.assertCurrentShareEpochs([at("shr_a", 1)])).toThrow();
      page.assertCurrentShareEpochs([at("shr_a", 2)]);
    }
    expect(JSON.parse(stored.get(STORAGE_KEY) ?? "")).toEqual([["shr_a", 2]]);
  });

  it("are kept for a limited number of shares", async () => {
    const page = await openPage();
    page.assertCurrentShareEpochs(
      Array.from({ length: 2_050 }, (_, index) => at(`shr_${index}`, 5)),
    );
    const kept = JSON.parse(stored.get(STORAGE_KEY) ?? "") as unknown[];
    expect(kept).toHaveLength(2_048);
    expect(kept[0]).toEqual(["shr_2", 5]);
  });
});
