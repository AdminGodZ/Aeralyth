import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = (path: string) =>
  readFileSync(resolve(import.meta.dirname, path), "utf8");

describe("leaving the dashboard", () => {
  let session: typeof import("@/features/auth/leave-session");
  let page: EventTarget & { location: { replace(url: string): void } };

  beforeEach(async () => {
    page = Object.assign(new EventTarget(), {
      location: { replace: vi.fn() },
    });
    vi.stubGlobal("window", page);
    vi.resetModules();
    session = await import("@/features/auth/leave-session");
    return () => vi.unstubAllGlobals();
  });

  it("locks the vault first and then loads the sign-in page anew", async () => {
    const steps: string[] = [];
    page.location.replace = (url) => void steps.push(`load ${url}`);
    await session.leaveSession({
      lock: async () => void steps.push("locked"),
    });
    expect(steps).toEqual(["locked", "load /login"]);
  });

  it("leaves even when locking fails", async () => {
    await expect(
      session.leaveSession({
        lock: () => Promise.reject(new Error("worker is gone")),
      }),
    ).rejects.toThrow("worker is gone");
    expect(page.location.replace).toHaveBeenCalledWith("/login");
  });

  it("leaves once when signing out also ends the event stream", async () => {
    const vault = { lock: vi.fn(async () => undefined) };
    const submit = vi.fn();
    await Promise.all([
      session.leaveSession(vault, submit),
      session.leaveSession(vault),
    ]);
    await session.leaveSession(vault);
    expect(vault.lock).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    expect(page.location.replace).not.toHaveBeenCalled();

    // A document that the browser kept and shows again can leave again.
    page.dispatchEvent(new Event("pagehide"));
    await session.leaveSession(vault);
    expect(page.location.replace).toHaveBeenCalledOnce();
  });

  it("reloads a sign-in page that the router opened from the dashboard", () => {
    const reload = vi.fn();
    session.leaveDashboardDocument({ reload });
    expect(reload).not.toHaveBeenCalled();
    session.rememberDashboard();
    session.leaveDashboardDocument({ reload });
    expect(reload).toHaveBeenCalledOnce();
  });

  it("is how both the sign-out button and an ended event stream leave", () => {
    expect(read("../dashboard/dashboard-sidebar.tsx")).toContain(
      "leaveSession(vault, () => form.submit())",
    );
    const stream = read("../realtime/realtime-provider.tsx");
    expect(stream).toContain("void leaveSession(vault).catch(");
    expect(stream).not.toContain('router.replace("/login")');
  });
});
