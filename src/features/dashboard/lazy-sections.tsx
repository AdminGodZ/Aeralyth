"use client";

import dynamic from "next/dynamic";

import type { DashboardSectionKey } from "@/features/dashboard/config";

// Settings, the user directory and the storage overview are each one section
// of the dashboard, yet a server component that imported them put all three,
// with the color picker and the admin tables behind them, into the code every
// dashboard page downloads. Loaded from here, each arrives with its own page.
// They still render on the server, so nothing appears later than before.
const loadProfileSettingsForm = () =>
  import("@/features/dashboard/profile-settings-form").then(
    (module) => module.ProfileSettingsForm,
  );
const loadStorageContent = () =>
  import("@/features/dashboard/storage-content").then(
    (module) => module.StorageContent,
  );
const loadUsersContent = () =>
  import("@/features/dashboard/users-content").then(
    (module) => module.UsersContent,
  );

export const ProfileSettingsForm = dynamic(loadProfileSettingsForm);
export const StorageContent = dynamic(loadStorageContent);
export const UsersContent = dynamic(loadUsersContent);

/**
 * Starts downloading a section's code when its link shows intent, so the code
 * is in memory by the time the page data arrives.
 */
export function preloadDashboardSection(sectionKey: DashboardSectionKey): void {
  const load =
    sectionKey === "settings"
      ? loadProfileSettingsForm
      : sectionKey === "storage"
        ? loadStorageContent
        : sectionKey === "users"
          ? loadUsersContent
          : null;
  // A failed warm-up is not surfaced; rendering the section retries it.
  load?.().catch(() => undefined);
}
