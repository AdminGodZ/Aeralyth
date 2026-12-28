"use client";

import { usePathname } from "next/navigation";
import { use } from "react";

import { Skeleton } from "@/components/ui/skeleton";
import { dashboardPatience } from "@/features/auth/sign-in-arrival";
import { getDashboardSection } from "@/features/dashboard/config";

const DASHBOARD_CARD_SKELETONS = [
  "used",
  "free",
  "files",
  "folders",
  "shared",
] as const;

export default function SectionLoading() {
  const patience = dashboardPatience();
  if (patience) use(patience);
  const pathname = usePathname();
  const section =
    getDashboardSection(pathname.split("/")[1] ?? "") ??
    getDashboardSection("files");

  if (!section) {
    return null;
  }

  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">
        Loading {section.title}
      </span>
      <header className="grid min-h-16 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 sm:px-6">
        <div className="min-w-0">
          <p className="text-lg font-medium leading-6">{section.title}</p>
          <p className="truncate text-sm text-muted-foreground">
            {section.subtitle}
          </p>
        </div>
        <Skeleton className="size-9 rounded-full lg:hidden" />
      </header>

      {section.key === "settings" ? (
        <SettingsLoading />
      ) : section.key === "storage" ? (
        <StorageLoading />
      ) : (
        <DashboardDataLoading />
      )}
    </>
  );
}

function SettingsLoading() {
  return (
    <div
      className="flex flex-1 flex-col overflow-hidden px-4 sm:px-8"
      aria-busy="true"
    >
      <div className="mx-auto grid w-full max-w-5xl gap-8 py-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <div className="space-y-3">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-4/5" />
          <Skeleton className="h-9 w-3/5" />
        </div>
        <div className="space-y-6">
          <Skeleton className="h-20 w-full" />
          <div className="space-y-3">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-3/4" />
          </div>
        </div>
      </div>
    </div>
  );
}

function StorageLoading() {
  return (
    <div className="storage-overview" aria-busy="true">
      <div className="storage-stage">
        <div className="storage-card">
          <div className="flex items-center gap-3.5 sm:gap-4">
            <Skeleton className="size-12 shrink-0 rounded-[0.875rem]" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-3.5 w-24" />
            </div>
            <Skeleton className="h-8 w-20" />
          </div>
          <Skeleton className="storage-matrix rounded-md" />
          <Skeleton className="h-5 w-40" />
        </div>
        <div className="storage-card storage-card-row">
          <Skeleton className="h-5 w-36" />
          <Skeleton className="h-5 w-20" />
        </div>
      </div>
    </div>
  );
}

function DashboardDataLoading() {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-4 py-5 sm:px-6"
      aria-busy="true"
    >
      <div className="grid shrink-0 gap-3 md:grid-cols-2 xl:grid-cols-5">
        {DASHBOARD_CARD_SKELETONS.map((skeleton) => (
          <div
            key={skeleton}
            className="flex min-h-24 items-center gap-4 rounded-md border p-4"
          >
            <Skeleton className="size-9 shrink-0" />
            <div className="w-full space-y-2">
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-6 w-1/3" />
            </div>
          </div>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden rounded-md border">
        <div className="flex min-h-14 items-center border-b px-4">
          <Skeleton className="h-4 w-32" />
        </div>
        <div className="space-y-4 p-4">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-4/5" />
        </div>
      </div>
    </div>
  );
}
