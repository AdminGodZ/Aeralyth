export type PageBudgetLimits = {
  /** Pages one address may ask for at once. */
  burst: number;
  /** Pages it earns back every second. */
  perSecond: number;
};

type Bucket = { pages: number; at: number };

/**
 * Counts the pages each network address asks for. An address nobody heard of
 * for a while has its whole budget again, so it need not be remembered.
 */
export class PageBudget {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly limits: PageBudgetLimits,
    private readonly maximumAddresses = 20_000,
  ) {}

  /**
   * Seconds to wait before the next page, or 0 if this one may be rendered.
   * Each of `networks` contains the one before it and has twice its budget.
   */
  take(networks: readonly string[], now = performance.now()): number {
    const { burst, perSecond } = this.limits;
    const budgets = networks.map((network, index) => {
      const known = this.buckets.get(network);
      const size = burst * 2 ** index;
      const rate = perSecond * 2 ** index;
      const pages = known
        ? Math.min(size, known.pages + ((now - known.at) / 1000) * rate)
        : size;
      return { network, pages, wait: pages < 1 ? (1 - pages) / rate : 0 };
    });
    const wait = Math.max(...budgets.map((budget) => budget.wait));
    for (const { network, pages } of budgets) {
      // Deleting first keeps the map in order of use, longest unused in front.
      this.buckets.delete(network);
      this.buckets.set(network, { pages: wait ? pages : pages - 1, at: now });
    }
    for (const oldest of this.buckets.keys()) {
      if (this.buckets.size <= this.maximumAddresses) break;
      this.buckets.delete(oldest);
    }
    return Math.ceil(wait);
  }

  get size() {
    return this.buckets.size;
  }
}

/**
 * What an address counts toward: an IPv4 address only itself, an IPv6 address
 * the /64, /56 and /48 it is in, because one customer may hold any of these.
 * The API counts its visitors the same way.
 */
export function visitorNetworks(address: string): string[] {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address);
  if (mapped) return [mapped[1]];
  if (!address.includes(":")) return [address];
  const [head, tail] = address.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(":") : [];
    while (groups.length + last.length < 8) groups.push("0");
    groups.push(...last);
  }
  const [first, second, third, subnet] = groups.map((group) =>
    Number.parseInt(group, 16),
  );
  return [
    [first, second, third, subnet],
    [first, second, third, subnet & 0xff00],
    [first, second, third],
  ].map(
    (network, index) =>
      `${network.map((group) => group.toString(16)).join(":")}::/${64 - 8 * index}`,
  );
}
