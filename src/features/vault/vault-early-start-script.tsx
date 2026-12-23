"use client";

import type { VaultUnlockMaterial } from "@/features/vault/protocol";
import { vaultEarlyStartScript } from "@/features/vault/vault-early-start";
import { useCameWithDocument } from "@/lib/use-came-with-document";

/** Starts the vault worker and its unlock material before hydration. */
export function VaultEarlyStartScript({
  material,
  nonce,
}: {
  material: VaultUnlockMaterial | null;
  nonce?: string;
}) {
  // Only a script in the document's HTML runs. When the sign-in page opens the
  // dashboard it has started both itself, and React would only warn about it.
  if (!useCameWithDocument()) return null;
  return (
    <script
      nonce={nonce}
      suppressHydrationWarning
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Nonce-bound bootstrap; its only request data is the caller's own encrypted unlock material, escaped as JSON.
      dangerouslySetInnerHTML={{ __html: vaultEarlyStartScript(material) }}
    />
  );
}
