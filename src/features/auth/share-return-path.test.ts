import { describe, expect, it } from "vitest";

import { getSafeShareReturnPath } from "@/features/auth/share-return-path";

// The same cases as `accepts_only_local_share_return_paths` in the API.
describe("getSafeShareReturnPath", () => {
  it.each([
    "/s/abc_123?folder=fil_456",
    "/l/shr_abc",
    "/s/a.b..c",
    "/s/...",
    "/s/abc?folder=../x",
    `/s/${"a".repeat(509)}`,
  ])("keeps %s", (path) => {
    expect(getSafeShareReturnPath(path)).toBe(path);
    expect(getSafeShareReturnPath(` ${path} `)).toBe(path);
  });

  it.each([
    undefined,
    "",
    "/files",
    "/lx/shr_abc",
    "//evil.example/s/abc",
    "https://example.com/s/abc",
    "/s/abc#fragment",
    "/s/..",
    "/s/../files",
    "/s/abc/../../api/auth/me",
    "/s/abc/./def",
    "/s/%2e%2e/files",
    "/s/.%2E/files",
    "/l/%2e/abc",
    "/s/..\\files",
    "/s\\abc",
    "/s/abc?folder=a\\b",
    "/s/abc\ndef",
    "/s/abc?folder=\u0000",
    "/s/abc\tdef",
    "/s/abc\u007f",
    "/s/\u00e4bc",
    "/s/abc?folder=\u202e",
    // White space to some, and part of the text to others.
    "\u0085/s/abc",
    "\u00a0/s/abc",
    "\ufeff/s/abc",
    "/s/abc\u2028",
    "\u000b/s/abc",
    `/s/${"a".repeat(510)}`,
    `/s/${"\u00f6".repeat(300)}`,
  ])("drops %j", (path) => {
    expect(getSafeShareReturnPath(path)).toBeNull();
  });
});
