import { VAULT_EARLY_START_SCRIPT } from "@/features/vault/vault-early-start";

/** Starts the vault worker and its unlock material before hydration. */
export function VaultEarlyStartScript({ nonce }: { nonce?: string }) {
  return (
    <script
      nonce={nonce}
      suppressHydrationWarning
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Static nonce-bound bootstrap; it holds no request data.
      dangerouslySetInnerHTML={{ __html: VAULT_EARLY_START_SCRIPT }}
    />
  );
}
