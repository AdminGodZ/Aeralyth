import type { Metadata } from "next";
import Link from "next/link";

import { AeralythLogo } from "@/components/aeralyth-logo";
import { DottedSurface } from "@/components/dotted-surface";
import { InvitationSetup } from "@/features/auth/invitation-setup";

export const metadata: Metadata = {
  title: "Accept invitation",
  description: "Set up your Aeralyth account.",
};

// The content security policy names a nonce for each request.
export const dynamic = "force-dynamic";

export default function InvitationPage() {
  return (
    <main className="relative isolate flex min-h-dvh items-center justify-center overflow-hidden bg-background px-5 py-10 text-foreground">
      <DottedSurface className="opacity-45" />
      <div className="relative z-10 w-full max-w-md">
        <Link
          href="/login"
          className="mx-auto mb-6 flex w-fit items-center gap-3"
        >
          <AeralythLogo className="size-11" />
          <span className="font-display text-2xl font-semibold">Aeralyth</span>
        </Link>
        <InvitationSetup />
      </div>
    </main>
  );
}
