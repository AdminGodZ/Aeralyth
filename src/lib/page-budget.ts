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

  /** Seconds to wait before the next page, or 0 if this one may be rendered. */
  take(address: string, now = performance.now()): number {
    const { burst, perSecond } = this.limits;
    const known = this.buckets.get(address);
    const pages = known
      ? Math.min(burst, known.pages + ((now - known.at) / 1000) * perSecond)
      : burst;
    const allowed = pages >= 1;
    // Deleting first keeps the map in order of use, longest unused in front.
    this.buckets.delete(address);
    this.buckets.set(address, { pages: allowed ? pages - 1 : pages, at: now });
    if (this.buckets.size > this.maximumAddresses) {
      const [oldest] = this.buckets.keys();
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    return allowed ? 0 : Math.max(1, Math.ceil((1 - pages) / perSecond));
  }

  get size() {
    return this.buckets.size;
  }
}

/**
 * The part of an address that belongs to one visitor: an IPv4 address, or the
 * /64 an IPv6 customer normally holds. The API counts sign-ins the same way.
 */
export function visitorNetwork(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address);
  if (mapped) return mapped[1];
  if (!address.includes(":")) return address;
  const [head, tail] = address.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(":") : [];
    while (groups.length + last.length < 8) groups.push("0");
    groups.push(...last);
  }
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/u, ""))
    .join(":");
}
