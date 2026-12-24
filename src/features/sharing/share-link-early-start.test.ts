import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SHARE_LINK_EARLY_START_SCRIPT,
  takeEarlyLinkRoot,
} from "@/features/sharing/share-link-early-start";
import { toBase64Url } from "@/features/vault/protocol";
import {
  deriveShareLinkAccessToken,
  SHARE_LINK_ACCESS_HEADER,
  shareLinkFragment,
  shareLinkOwner,
} from "@/features/vault/share-link-key";
import { VAULT_WORKER_URL } from "@/generated/worker-assets";

const shareId = "shr_AbCd-1234_xyz";
type Start = { shareId: string; root: Promise<Response> };

/** Runs the inline script in a stand-in for the browser's globals. */
function runScript(pathname: string, hash: string) {
  const workers: Array<{ url: string; options: unknown }> = [];
  const fetched: Array<{ url: string; init: RequestInit }> = [];
  const window: {
    __aeralythLinkEarlyStart?: Start;
    __aeralythVaultEarlyStart?: { worker?: unknown };
  } = {};
  class FakeWorker {
    constructor(url: string, options: unknown) {
      workers.push({ url, options });
    }
    addEventListener() {}
  }
  const fetch = async (url: string, init: RequestInit) => {
    fetched.push({ url, init });
    return new Response("{}");
  };
  new Function(
    "window",
    "location",
    "Worker",
    "fetch",
    SHARE_LINK_EARLY_START_SCRIPT,
  )(window, { pathname, hash }, FakeWorker, fetch);
  return { window, workers, fetched };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the share page's inline early start", () => {
  it("asks for the item with the token the viewer would derive", async () => {
    // Keys whose base64url uses both replaced characters and none.
    const owner = await shareLinkOwner(new Uint8Array(32));
    for (const [fill, named] of [
      [0, null],
      [0xfb, owner],
      [0xff, null],
    ] as const) {
      const key = new Uint8Array(32).fill(fill);
      key[31] = 7;
      const { window, workers, fetched } = runScript(
        `/l/${shareId}`,
        `#${shareLinkFragment({ linkKey: key, owner: named })}`,
      );
      await window.__aeralythLinkEarlyStart?.root;

      expect(workers).toEqual([
        {
          url: VAULT_WORKER_URL,
          options: { type: "module", name: "aeralyth-vault" },
        },
      ]);
      expect(window.__aeralythVaultEarlyStart?.worker).toBeDefined();
      expect(fetched).toEqual([
        {
          url: `/api/vault-links/${shareId}`,
          init: {
            cache: "no-store",
            credentials: "same-origin",
            headers: {
              [SHARE_LINK_ACCESS_HEADER]: toBase64Url(
                await deriveShareLinkAccessToken(key, shareId),
              ),
            },
          },
        },
      ]);
    }
  });

  it("asks for nothing when the link is incomplete or malformed", () => {
    const key = toBase64Url(new Uint8Array(32));
    for (const [pathname, hash] of [
      [`/l/${shareId}`, ""],
      [`/l/${shareId}`, `#${key.slice(1)}`],
      [`/l/${shareId}`, `#${key}.`],
      [`/l/${shareId}`, `#${key}.${"A".repeat(21)}`],
      ["/l/shr_../../auth", `#${key}`],
      [`/s/${shareId}`, `#${key}`],
    ]) {
      const { window, fetched } = runScript(pathname, hash);
      expect(window.__aeralythLinkEarlyStart, pathname + hash).toBeUndefined();
      expect(fetched).toEqual([]);
    }
  });

  it("hands the response over once, and only for its own link", async () => {
    const response = new Response("{}");
    const root = Promise.resolve(response);
    vi.stubGlobal("window", { __aeralythLinkEarlyStart: { shareId, root } });

    expect(await takeEarlyLinkRoot("shr_other")).toBeNull();
    expect(await takeEarlyLinkRoot(shareId)).toBe(response);
    expect(await takeEarlyLinkRoot(shareId)).toBeNull();
  });

  it("leaves a failed request to the viewer", async () => {
    const root = Promise.reject(new TypeError("offline"));
    vi.stubGlobal("window", { __aeralythLinkEarlyStart: { shareId, root } });
    expect(await takeEarlyLinkRoot(shareId)).toBeNull();
  });
});
