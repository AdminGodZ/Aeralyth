import { describe, expect, it } from "vitest";

import { PageBudget, visitorNetworks } from "@/lib/page-budget";

describe("page budget", () => {
  it("allows a burst, then one page for every one earned back", () => {
    const budget = new PageBudget({ burst: 3, perSecond: 2 });
    expect([0, 0, 0, 0].map((now) => budget.take(["a"], now))).toEqual([
      0, 0, 0, 1,
    ]);
    expect(budget.take(["a"], 400)).toBe(1);
    expect(budget.take(["a"], 500)).toBe(0);
    expect(budget.take(["a"], 500)).toBe(1);
    // A long pause restores the burst and no more than that.
    expect([1, 2, 3, 4].map(() => budget.take(["a"], 1_000_000))).toEqual([
      0, 0, 0, 1,
    ]);
  });

  it("says how long a slow budget takes", () => {
    const budget = new PageBudget({ burst: 1, perSecond: 0.1 });
    expect(budget.take(["a"], 0)).toBe(0);
    expect(budget.take(["a"], 0)).toBe(10);
    expect(budget.take(["a"], 6_000)).toBe(4);
  });

  it("counts every address on its own", () => {
    const budget = new PageBudget({ burst: 1, perSecond: 1 });
    expect(budget.take(["a"], 0)).toBe(0);
    expect(budget.take(["b"], 0)).toBe(0);
    expect(budget.take(["a"], 0)).toBe(1);
  });

  it("remembers a limited number of addresses and forgets the quietest", () => {
    const budget = new PageBudget({ burst: 1, perSecond: 0.001 }, 100);
    budget.take(["busy"], 0);
    for (let index = 0; index < 1_000; index += 1) {
      budget.take([`address-${index}`], index);
      expect(budget.take(["busy"], index)).toBeGreaterThan(0);
    }
    expect(budget.size).toBe(100);
  });

  it("gives a wider network twice the pages", () => {
    const budget = new PageBudget({ burst: 2, perSecond: 1 });
    const open = (address: string, now = 0) =>
      budget.take([address, "wide"], now);
    expect([open("a"), open("a"), open("a")]).toEqual([0, 0, 1]);
    // What an address was refused costs its network nothing.
    expect([open("b"), open("b"), open("c")]).toEqual([0, 0, 1]);
    expect(budget.take(["elsewhere"], 0)).toBe(0);
    expect([open("c", 500), open("c", 500)]).toEqual([0, 1]);
  });
});

describe("visitor networks", () => {
  it.each([
    ["203.0.113.7", ["203.0.113.7"]],
    ["::ffff:203.0.113.7", ["203.0.113.7"]],
    [
      "2001:db8:1:1234:3:4:5:6",
      ["2001:db8:1:1234::/64", "2001:db8:1:1200::/56", "2001:db8:1::/48"],
    ],
    [
      "2001:0DB8:0001:0002::9",
      ["2001:db8:1:2::/64", "2001:db8:1:0::/56", "2001:db8:1::/48"],
    ],
    ["::1", ["0:0:0:0::/64", "0:0:0:0::/56", "0:0:0::/48"]],
  ])("counts %s toward %j", (address, networks) => {
    expect(visitorNetworks(address)).toEqual(networks);
  });
});
