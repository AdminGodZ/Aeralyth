import { cookies, headers } from "next/headers";
import type { ReactNode } from "react";
import { SignInArrival } from "@/features/auth/sign-in-transition";
import { getDashboardSession } from "@/features/dashboard/dashboard-session";
import { DashboardFrame } from "@/features/dashboard/dashboard-shell";
import { VaultEarlyStartScript } from "@/features/vault/vault-early-start-script";
import { getVaultUnlockMaterial } from "@/lib/api";
import { getConfiguredStorageOrigin } from "@/lib/storage-origin";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  // The unlock material travels with the page: a remembered vault resumes from
  // it, and asking for it from the browser costs a round trip on every load.
  const [
    { csrfToken, currentUser, realtimeCursor },
    unlockMaterial,
    cookieStore,
    headerList,
  ] = await Promise.all([
    getDashboardSession(),
    getVaultUnlockMaterial(),
    cookies(),
    headers(),
  ]);
  const initialSidebarCollapsed =
    cookieStore.get("aeralyth_sidebar_collapsed")?.value === "1";

  return (
    <SignInArrival>
      <DashboardFrame
        earlyStart={
          currentUser.vaultConfigured ? (
            <VaultEarlyStartScript
              material={unlockMaterial}
              nonce={headerList.get("x-nonce") ?? undefined}
            />
          ) : null
        }
        currentUser={currentUser}
        csrfToken={csrfToken}
        initialSidebarCollapsed={initialSidebarCollapsed}
        realtimeCursor={realtimeCursor}
        storageOrigin={getConfiguredStorageOrigin()}
      >
        {children}
      </DashboardFrame>
    </SignInArrival>
  );
}
