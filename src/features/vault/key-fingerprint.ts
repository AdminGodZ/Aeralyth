/**
 * A key fingerprint in groups of four, so two people can read it to each
 * other. It is base64url: upper and lower case differ, spacing does not count.
 */
export function formatKeyFingerprint(fingerprint: string): string {
  return fingerprint.match(/.{1,4}/gu)?.join(" ") ?? fingerprint;
}

export function normalizeKeyFingerprint(fingerprint: string): string {
  return fingerprint.replace(/\s+/gu, "");
}
