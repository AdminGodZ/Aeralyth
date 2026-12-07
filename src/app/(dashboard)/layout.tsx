import { cookies, headers } from "next/headers";
import type { ReactNode } from "react";
import { getDashboardSession } from "@/features/dashboard/dashboard-session";
import { DashboardFrame } from "@/features/dashboard/dashboard-shell";
import { VaultEarlyStartScript } from "@/features/vault/vault-early-start-script";
import { getConfiguredStorageOrigin } from "@/lib/storage-origin";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  const [{ csrfToken, currentUser, realtimeCursor }, cookieStore, headerList] =
    await Promise.all([getDashboardSession(), cookies(), headers()]);
  const initialSidebarCollapsed =
    cookieStore.get("aeralyth_sidebar_collapsed")?.value === "1";
  const resumesVault =
    currentUser.e2eeMode !== "off" && currentUser.vaultConfigured;

  return (
    <DashboardFrame
      earlyStart={
        resumesVault ? (
          <VaultEarlyStartScript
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
  );
}
