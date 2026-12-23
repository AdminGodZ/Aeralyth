import {
  asBufferSource,
  fromBase64Url,
  sha256,
  toBase64Url,
} from "@/features/vault/protocol";

/**
 * A link share's secret is its 32-byte share-epoch key. It travels only in the
 * URL fragment, which browsers never send to a server. The server instead sees
 * an access token derived from it, and stores only that token's SHA-256.
 */
export const SHARE_LINK_KEY_BYTES = 32;
export const SHARE_LINK_ACCESS_HEADER = "x-aeralyth-link-access";
export const SHARE_LINK_PATH_PREFIX = "/l/";
export const SHARE_LINK_ACCESS_SALT = "aeralyth/share-link/v1";
/** Followed by the share ID. */
export const SHARE_LINK_ACCESS_INFO_PREFIX = "aeralyth/share-link/access/v1/";

const SHARE_ID_PATTERN = /^shr_[A-Za-z0-9_-]{4,92}$/u;
const encoder = new TextEncoder();

export function isShareLinkId(value: string): boolean {
  return SHARE_ID_PATTERN.test(value);
}

export async function deriveShareLinkAccessToken(
  linkKey: Uint8Array,
  shareId: string,
): Promise<Uint8Array> {
  assertLinkKey(linkKey);
  if (!isShareLinkId(shareId)) throw new Error("The share ID is invalid.");
  const key = await crypto.subtle.importKey(
    "raw",
    asBufferSource(linkKey),
    "HKDF",
    false,
    ["deriveBits"],
  );
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: asBufferSource(encoder.encode(SHARE_LINK_ACCESS_SALT)),
        info: asBufferSource(
          encoder.encode(`${SHARE_LINK_ACCESS_INFO_PREFIX}${shareId}`),
        ),
      },
      key,
      256,
    ),
  );
}

export async function shareLinkAccessHash(
  linkKey: Uint8Array,
  shareId: string,
): Promise<Uint8Array> {
  const token = await deriveShareLinkAccessToken(linkKey, shareId);
  try {
    return await sha256(token);
  } finally {
    token.fill(0);
  }
}

export function shareLinkUrl(
  origin: string,
  shareId: string,
  linkKey: Uint8Array,
): string {
  assertLinkKey(linkKey);
  if (!isShareLinkId(shareId)) throw new Error("The share ID is invalid.");
  return `${origin}${SHARE_LINK_PATH_PREFIX}${shareId}#${toBase64Url(linkKey)}`;
}

/** Reads the link key from a `#fragment`, or null when it is missing. */
export function parseShareLinkFragment(fragment: string): Uint8Array | null {
  const value = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) return null;
  try {
    const key = fromBase64Url(value);
    return key.length === SHARE_LINK_KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

function assertLinkKey(linkKey: Uint8Array): void {
  if (linkKey.length !== SHARE_LINK_KEY_BYTES) {
    throw new Error("The share link key is invalid.");
  }
}
