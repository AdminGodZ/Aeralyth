import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import type { VaultUnlockMaterial } from "@/features/vault/protocol";
import { vaultEarlyStartScript } from "@/features/vault/vault-early-start";
import { VaultEarlyStartScript } from "@/features/vault/vault-early-start-script";

const MATERIAL = {
  formatVersion: 1,
  vaultVersion: 3,
} as unknown as VaultUnlockMaterial;

it("puts the nonce-bound script into the document's HTML", () => {
  expect(
    renderToStaticMarkup(
      createElement(VaultEarlyStartScript, {
        material: MATERIAL,
        nonce: "bm9uY2U=",
      }),
    ),
  ).toBe(
    `<script nonce="bm9uY2U=">${vaultEarlyStartScript(MATERIAL)}</script>`,
  );
});
