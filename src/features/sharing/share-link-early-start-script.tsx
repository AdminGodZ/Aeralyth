import { SHARE_LINK_EARLY_START_SCRIPT } from "@/features/sharing/share-link-early-start";

/** Starts the crypto worker and the shared item's request before hydration. */
export function ShareLinkEarlyStartScript({ nonce }: { nonce?: string }) {
  return (
    <script
      nonce={nonce}
      suppressHydrationWarning
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Static nonce-bound bootstrap; it holds no request data.
      dangerouslySetInnerHTML={{ __html: SHARE_LINK_EARLY_START_SCRIPT }}
    />
  );
}
