import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";

import { AeralythLogo } from "@/components/aeralyth-logo";
import { DottedSurface } from "@/components/dotted-surface";
import { ShareLinkEarlyStartScript } from "@/features/sharing/share-link-early-start-script";
import { ShareLinkViewer } from "@/features/sharing/share-link-viewer";
import { isShareLinkId } from "@/features/vault/share-link-key";

export const metadata: Metadata = {
  title: "Shared item",
  description: "Open an end-to-end encrypted Aeralyth share.",
  robots: {
    index: false,
    follow: false,
    nocache: true,
  },
  referrer: "no-referrer",
};

type ShareLinkPageProps = {
  params: Promise<{ shareId: string }>;
};

/**
 * The item's key is in the URL fragment, which never reaches the server, so
 * everything about the item is fetched and decrypted in the browser.
 */
export default async function ShareLinkPage({ params }: ShareLinkPageProps) {
  const [{ shareId }, requestHeaders] = await Promise.all([params, headers()]);
  if (!isShareLinkId(shareId)) notFound();

  return (
    <main className="relative isolate min-h-dvh overflow-hidden bg-background px-4 py-8 text-foreground sm:px-6">
      <ShareLinkEarlyStartScript
        nonce={requestHeaders.get("x-nonce") ?? undefined}
      />
      <DottedSurface className="opacity-35" />
      <div className="relative z-10 mx-auto w-full max-w-5xl">
        <Link href="/login" className="mb-7 flex w-fit items-center gap-3">
          <AeralythLogo className="size-10" />
          <span className="font-display text-2xl font-semibold">Aeralyth</span>
        </Link>
        <ShareLinkViewer shareId={shareId} />
      </div>
    </main>
  );
}
