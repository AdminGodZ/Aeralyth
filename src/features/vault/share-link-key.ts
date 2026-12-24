import {
  asBufferSource,
  fromBase64Url,
  sha256,
  sha256Parts,
  toBase64Url,
} from "@/features/vault/protocol";

/**
 * A link share's secret is its 32-byte share-epoch key. It travels only in the
 * URL fragment, which browsers never send to a server. The server instead sees
 * an access token derived from it, and stores only that token's SHA-256.
 *
 * After the key the fragment names the owner's signing key, so that a visitor
 * opens only what that person signed. Links made before that carry the key
 * alone and keep working.
 */
export type ShareLinkSecret = { linkKey: Uint8Array; owner: string | null };

export const SHARE_LINK_KEY_BYTES = 32;
export const SHARE_LINK_ACCESS_HEADER = "x-aeralyth-link-access";
export const SHARE_LINK_PATH_PREFIX = "/l/";
export const SHARE_LINK_ACCESS_SALT = "aeralyth/share-link/v1";
/** Followed by the share ID. */
export const SHARE_LINK_ACCESS_INFO_PREFIX = "aeralyth/share-link/access/v1/";

const SHARE_LINK_OWNER_DOMAIN = "aeralyth/share-link/owner/v1";
const SHARE_LINK_OWNER_BYTES = 16;
const SHARE_ID_PATTERN = /^shr_[A-Za-z0-9_-]{4,92}$/u;
const SHARE_LINK_OWNER_PATTERN = /^[A-Za-z0-9_-]{21}[AQgw]$/u;
const SHARE_LINK_FRAGMENT_PATTERN =
  /^([A-Za-z0-9_-]{43})(?:\.([A-Za-z0-9_-]{21}[AQgw]))?$/u;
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

export function isShareLinkOwner(value: unknown): value is string {
  return typeof value === "string" && SHARE_LINK_OWNER_PATTERN.test(value);
}

/** The short form of an owner's Ed25519 public key that links carry. */
export async function shareLinkOwner(publicKey: Uint8Array): Promise<string> {
  const digest = await sha256Parts(
    encoder.encode(SHARE_LINK_OWNER_DOMAIN),
    publicKey,
  );
  return toBase64Url(digest.subarray(0, SHARE_LINK_OWNER_BYTES));
}

export function shareLinkFragment({ linkKey, owner }: ShareLinkSecret): string {
  assertLinkKey(linkKey);
  if (owner === null) return toBase64Url(linkKey);
  if (!isShareLinkOwner(owner)) throw new Error("The link owner is invalid.");
  return `${toBase64Url(linkKey)}.${owner}`;
}

export function shareLinkUrl(
  origin: string,
  shareId: string,
  secret: ShareLinkSecret,
): string {
  if (!isShareLinkId(shareId)) throw new Error("The share ID is invalid.");
  return `${origin}${SHARE_LINK_PATH_PREFIX}${shareId}#${shareLinkFragment(secret)}`;
}

/** Reads what a link's `#fragment` holds, or null when it is incomplete. */
export function parseShareLinkFragment(
  fragment: string,
): ShareLinkSecret | null {
  const match = SHARE_LINK_FRAGMENT_PATTERN.exec(
    fragment.startsWith("#") ? fragment.slice(1) : fragment,
  );
  if (!match) return null;
  try {
    const linkKey = fromBase64Url(match[1]);
    return linkKey.length === SHARE_LINK_KEY_BYTES
      ? { linkKey, owner: match[2] ?? null }
      : null;
  } catch {
    return null;
  }
}

function assertLinkKey(linkKey: Uint8Array): void {
  if (linkKey.length !== SHARE_LINK_KEY_BYTES) {
    throw new Error("The share link key is invalid.");
  }
}
