import "server-only";

import { redirect } from "next/navigation";
import { cache } from "react";

import { needsFirstPassword } from "@/features/auth/first-password";
import { getSessionBootstrapState } from "@/lib/api";

export const getDashboardSession = cache(async () => {
  const session = await getSessionBootstrapState();

  if (session.status === "unavailable") {
    redirect("/login?error=backend");
  }

  // The sign-in page is where a temporary password is replaced.
  if (session.status === "unauthorized" || needsFirstPassword(session.user)) {
    redirect("/login");
  }

  return {
    csrfToken: session.csrfToken,
    currentUser: session.user,
    realtimeCursor: session.realtimeCursor,
  };
});
