import Link from "next/link";

import { Button } from "@/components/ui/button";

// The page Next brings along has styles that the security policy refuses.
export default function NotFound() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center px-6 text-center">
      <h1 className="font-display text-2xl font-semibold">
        This page does not exist
      </h1>
      <p className="mt-2 text-sm text-muted-foreground">
        The address may be wrong, or the page was removed.
      </p>
      <Button asChild variant="outline" className="mt-6">
        <Link href="/" prefetch={false}>
          Go to Aeralyth
        </Link>
      </Button>
    </main>
  );
}
