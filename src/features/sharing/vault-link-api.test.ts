import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getVaultLinkRoot } from "@/features/sharing/vault-link-api";

const busy = (status = 503, retryAfter = "1") =>
  new Response("too many share links are being opened", {
    status,
    headers: { "Retry-After": retryAfter },
  });
const opened = () => Response.json({ shareId: "shr_a" });

describe("opening a share link", () => {
  const fetch = vi.fn<() => Promise<Response>>();
  beforeEach(() => {
    vi.useFakeTimers();
    fetch.mockReset();
    vi.stubGlobal("fetch", fetch);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits for its turn while many links are being opened", async () => {
    fetch
      .mockResolvedValueOnce(busy(429))
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(opened());
    const root = getVaultLinkRoot(
      "shr_a",
      "token",
      undefined,
      Promise.resolve(busy()),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(await root).toEqual({ shareId: "shr_a" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("gives up after a few attempts", async () => {
    fetch.mockImplementation(async () => busy());
    const failed = expect(
      getVaultLinkRoot("shr_a", "token"),
    ).rejects.toMatchObject({ status: 503, failure: "unavailable" });
    await vi.runAllTimersAsync();
    await failed;
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("does not repeat what waiting a moment cannot change", async () => {
    for (const answer of [busy(429, "60"), busy(404)]) {
      fetch.mockReset().mockResolvedValue(answer);
      await expect(getVaultLinkRoot("shr_a", "token")).rejects.toMatchObject({
        status: answer.status,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("stops waiting when the page is left", async () => {
    fetch.mockImplementation(async () => busy());
    const left = new AbortController();
    const root = getVaultLinkRoot("shr_a", "token", left.signal);
    const aborted = expect(root).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(10);
    left.abort();
    await aborted;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
