import { describe, expect, it } from "vitest";

import { sha256, toBase64Url } from "@/features/vault/protocol";
import {
  deriveShareLinkAccessToken,
  isShareLinkId,
  isShareLinkOwner,
  parseShareLinkFragment,
  shareLinkAccessHash,
  shareLinkFragment,
  shareLinkOwner,
  shareLinkUrl,
} from "@/features/vault/share-link-key";

const shareId = "shr_abcdefghijklmnopqrstuvwx";
const linkKey = Uint8Array.from({ length: 32 }, (_, index) => index);

describe("share link keys", () => {
  it("puts the key only in the fragment and reads it back", () => {
    for (const owner of [null, "AAECAwQFBgcICQoLDA0ODw"]) {
      const secret = { linkKey, owner };
      const url = shareLinkUrl("https://drive.example", shareId, secret);
      const parsed = new URL(url);
      expect(parsed.pathname).toBe(`/l/${shareId}`);
      expect(parsed.search).toBe("");
      expect(parseShareLinkFragment(parsed.hash)).toEqual(secret);
    }
  });

  it("names an owner by a short digest of their signing key", async () => {
    const owner = await shareLinkOwner(new Uint8Array(32).fill(7));
    expect(isShareLinkOwner(owner)).toBe(true);
    expect(await shareLinkOwner(new Uint8Array(32).fill(7))).toBe(owner);
    expect(await shareLinkOwner(new Uint8Array(32).fill(8))).not.toBe(owner);
    // Links that people keep depend on this value.
    expect(owner).toBe("QyfzUcQeMOtjeX4CDqMMdw");
  });

  it("rejects fragments that are not a whole key", () => {
    expect(parseShareLinkFragment("")).toBeNull();
    expect(parseShareLinkFragment("#abc")).toBeNull();
    expect(parseShareLinkFragment(`#${toBase64Url(linkKey)}x`)).toBeNull();
    expect(parseShareLinkFragment(`#${"!".repeat(43)}`)).toBeNull();
    const full = shareLinkFragment({
      linkKey,
      owner: "AAECAwQFBgcICQoLDA0ODw",
    });
    // A link that lost its end is refused, not opened without its owner.
    expect(parseShareLinkFragment(full.slice(0, -1))).toBeNull();
    expect(parseShareLinkFragment(full.slice(0, 44))).toBeNull();
    expect(parseShareLinkFragment(`${full}A`)).toBeNull();
  });

  it("derives a per-share access token that is not the key", async () => {
    const token = await deriveShareLinkAccessToken(linkKey, shareId);
    const again = await deriveShareLinkAccessToken(linkKey, shareId);
    const other = await deriveShareLinkAccessToken(
      linkKey,
      "shr_zzzzzzzzzzzzzzzzzzzzzzzz",
    );
    expect(token).toHaveLength(32);
    expect(token).toEqual(again);
    expect(token).not.toEqual(linkKey);
    expect(token).not.toEqual(other);
    expect(await shareLinkAccessHash(linkKey, shareId)).toEqual(
      await sha256(token),
    );
  });

  it("validates share IDs and key lengths", async () => {
    expect(isShareLinkId(shareId)).toBe(true);
    expect(isShareLinkId("fil_abcdef")).toBe(false);
    for (const secret of [
      { linkKey: new Uint8Array(31), owner: null },
      { linkKey, owner: "short" },
    ]) {
      expect(() =>
        shareLinkUrl("https://drive.example", shareId, secret),
      ).toThrow();
    }
    await expect(
      deriveShareLinkAccessToken(linkKey, "not-a-share"),
    ).rejects.toThrow();
  });
});
