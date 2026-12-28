import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ARRIVAL_PATIENCE_MS,
  dashboardPatience,
  endArrival,
  expectDashboard,
} from "@/features/auth/sign-in-arrival";

describe("the wait for the dashboard after a sign-in", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    endArrival();
    vi.useRealTimers();
  });

  it("lets the skeleton show at once when nobody is signing in", () => {
    expect(dashboardPatience()).toBeNull();
  });

  it("hands out the same promise on every render", () => {
    expectDashboard();
    expect(dashboardPatience()).toBeInstanceOf(Promise);
    expect(dashboardPatience()).toBe(dashboardPatience());
  });

  it("ends once the dashboard is there", async () => {
    expectDashboard();
    const patience = dashboardPatience();
    endArrival();
    await expect(patience).resolves.toBeUndefined();
    expect(dashboardPatience()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on a slow server and shows the skeleton", async () => {
    expectDashboard();
    const patience = dashboardPatience();
    await vi.advanceTimersByTimeAsync(ARRIVAL_PATIENCE_MS - 1);
    expect(dashboardPatience()).toBe(patience);
    await vi.advanceTimersByTimeAsync(1);
    await expect(patience).resolves.toBeUndefined();
    expect(dashboardPatience()).toBeNull();
  });

  it("starts over with the next sign-in", async () => {
    expectDashboard();
    const first = dashboardPatience();
    await vi.advanceTimersByTimeAsync(ARRIVAL_PATIENCE_MS - 1);
    expectDashboard();
    await expect(first).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(dashboardPatience()).not.toBeNull();
  });
});
