import { describe, expect, it } from "vitest";

import { sha256, toBase64Url } from "@/features/vault/protocol";
import {
  deriveShareLinkAccessToken,
  isShareLinkId,
  parseShareLinkFragment,
  shareLinkAccessHash,
  shareLinkUrl,
} from "@/features/vault/share-link-key";

const shareId = "shr_abcdefghijklmnopqrstuvwx";
const linkKey = Uint8Array.from({ length: 32 }, (_, index) => index);

describe("share link keys", () => {
  it("puts the key only in the fragment and reads it back", () => {
    const url = shareLinkUrl("https://drive.example", shareId, linkKey);
    const parsed = new URL(url);
    expect(parsed.pathname).toBe(`/l/${shareId}`);
    expect(parsed.search).toBe("");
    expect(parseShareLinkFragment(parsed.hash)).toEqual(linkKey);
  });

  it("rejects fragments that are not a whole key", () => {
    expect(parseShareLinkFragment("")).toBeNull();
    expect(parseShareLinkFragment("#abc")).toBeNull();
    expect(parseShareLinkFragment(`#${toBase64Url(linkKey)}x`)).toBeNull();
    expect(parseShareLinkFragment(`#${"!".repeat(43)}`)).toBeNull();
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
    expect(() =>
      shareLinkUrl("https://drive.example", shareId, new Uint8Array(31)),
    ).toThrow();
    await expect(
      deriveShareLinkAccessToken(linkKey, "not-a-share"),
    ).rejects.toThrow();
  });
});
