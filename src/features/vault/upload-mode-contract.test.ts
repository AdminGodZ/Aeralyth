import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { VAULT_SINGLE_UPLOAD_MAX_CIPHERTEXT_BYTES } from "@/features/vault/protocol";
import { VAULT_INLINE_UPLOAD_MAX_BYTES } from "@/features/vault/vault-wire";

describe("encrypted upload mode contract", () => {
  it("pre-encrypts exactly the uploads the server plans as single objects", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../../../backend/src/e2ee.rs"),
      "utf8",
    );
    const factors = source
      .match(/pub const UPLOAD_PART_BYTES: u64 = ([\d_ *]+);/u)?.[1]
      ?.split("*")
      .map((factor) => Number(factor.trim().replaceAll("_", "")));

    expect(factors?.every(Number.isSafeInteger)).toBe(true);
    expect(factors?.reduce((product, factor) => product * factor, 1)).toBe(
      VAULT_SINGLE_UPLOAD_MAX_CIPHERTEXT_BYTES,
    );
    // Multipart starts strictly above the part size.
    expect(source).toContain("ciphertext_bytes > UPLOAD_PART_BYTES");
  });

  it("sends inline exactly the file sizes the server decodes", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../../../backend/src/vault_wire.rs"),
      "utf8",
    );
    const limit = source
      .match(/pub const MAX_INLINE_UPLOAD_BYTES: usize = ([\d_ *+]+);/u)?.[1]
      ?.split("+")
      .map((term) =>
        term
          .split("*")
          .reduce(
            (product, factor) =>
              product * Number(factor.trim().replaceAll("_", "")),
            1,
          ),
      )
      .reduce((sum, term) => sum + term, 0);

    expect(limit).toBe(VAULT_INLINE_UPLOAD_MAX_BYTES);
  });
});
