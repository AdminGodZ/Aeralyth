import { lookup as systemLookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

import { UploadRequestError } from "@/features/uploads/upload-retry";
import { createNodeAgent } from "@/mcp/keep-alive";
import { printable } from "@/mcp/printable";

/**
 * Encrypted file data goes straight to and from storage, at addresses the API
 * hands out per file. The guard lets those requests reach one storage only:
 * the origins the owner configured or, without any, the first one the API
 * named. They use HTTPS, follow no redirect, and connect to this machine or a
 * private network only when the API itself is on one.
 */
export type StorageGuardOptions = {
  apiOrigin: string;
  /** From parseStorageOrigins. Empty: keep to the first origin used. */
  allowedOrigins?: string[];
  log?(message: string): void;
  lookup?: AddressLookup;
};

export type AddressLookup = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

/** Never retried: asking again gives the same address. */
export class StorageAddressError extends UploadRequestError {
  constructor(message: string) {
    super({ message });
    this.name = "StorageAddressError";
  }
}

type Reach = "loopback" | "private" | "public";

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  PRIVATE.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["64:ff9b:1::", 48],
  ["fc00::", 7],
  ["fe80::", 9],
  ["ff00::", 8],
] as const) {
  PRIVATE.addSubnet(network, prefix, "ipv6");
}
// Networks without IPv4 reach IPv4 addresses through this prefix.
const TRANSLATED = new BlockList();
TRANSLATED.addSubnet("64:ff9b::", 96, "ipv6");

/** Where an address leads: this machine, a private network or the internet. */
export function reachOf(address: string): Reach {
  const family = isIP(address) === 6 ? "ipv6" : "ipv4";
  if (family === "ipv6" && TRANSLATED.check(address, family)) {
    return reachOf(embeddedAddress(address));
  }
  if (LOOPBACK.check(address, family)) return "loopback";
  return PRIVATE.check(address, family) ? "private" : "public";
}

/** The IPv4 address in the last 32 bits of an IPv6 address. */
function embeddedAddress(address: string): string {
  const { hostname } = new URL(`http://[${address}]`);
  const groups = hostname.slice(1, -1).split("::").at(-1)?.split(":") ?? [];
  const bits = groups.reduce(
    (value, group) => value * 0x10000 + Number.parseInt(group || "0", 16),
    0,
  );
  return [24, 16, 8, 0].map((shift) => (bits >>> shift) & 255).join(".");
}

/** Reads the origins in AERALYTH_STORAGE_URL, separated by spaces or commas. */
export function parseStorageOrigins(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[\s,]+/u)
    .filter(Boolean)
    .map((item) => {
      const url = URL.canParse(item) ? new URL(item) : null;
      if (url?.protocol !== "https:" && url?.protocol !== "http:") {
        throw new Error(
          `AERALYTH_STORAGE_URL must hold https:// addresses, not “${printable(item)}”.`,
        );
      }
      return url.origin;
    });
}

const resolveAddresses: AddressLookup = (hostname) =>
  new Promise((resolve, reject) => {
    systemLookup(hostname, { all: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });

export class StorageGuard {
  private readonly apiHost: string;
  private readonly configured: boolean;
  private readonly origins: string[];
  private readonly lookup: AddressLookup;
  private readonly log: (message: string) => void;
  private apiReach: Promise<Reach> | null = null;
  private checksConnections = false;

  constructor({
    apiOrigin,
    allowedOrigins = [],
    log = () => undefined,
    lookup = resolveAddresses,
  }: StorageGuardOptions) {
    this.apiHost = hostOf(new URL(apiOrigin));
    this.configured = allowedOrigins.length > 0;
    this.origins = [...allowedOrigins];
    this.lookup = lookup;
    this.log = log;
  }

  /** An agent that checks the very addresses it then connects to. */
  createAgent(): ReturnType<typeof createNodeAgent> {
    const agent = createNodeAgent({ connect: { lookup: this.checkedLookup } });
    this.checksConnections = agent !== null;
    return agent;
  }

  /** `send` for requests to storage only; anything else is refused. */
  fetchThrough(send: typeof fetch): typeof fetch {
    return (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      this.checkOrigin(url);
      const host = hostOf(url);
      if (isIP(host)) {
        // Connecting to a bare address looks nothing up.
        await this.checkReach(host, [host]);
      } else if (
        !this.checksConnections ||
        (host === this.apiHost && url.protocol === "http:")
      ) {
        // Look ahead where no agent of its own checks the connection, as
        // behind a proxy. The agent also lets every connection to the API's
        // host pass, and cannot tell which of them would be without HTTPS.
        const found = await this.lookup(host).catch(() => []);
        await this.checkReach(
          host,
          found.map((item) => item.address),
        );
      }
      try {
        return await send(input, { ...init, redirect: "manual" });
      } catch (failure) {
        const cause = failure instanceof Error ? failure.cause : null;
        throw cause instanceof StorageAddressError ? cause : failure;
      }
    }) as typeof fetch;
  }

  private checkOrigin(url: URL): void {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new StorageAddressError(
        "Aeralyth named a storage address that is not a web address.",
      );
    }
    if (this.origins.includes(url.origin)) return;
    if (this.origins.length > 0) {
      throw new StorageAddressError(
        `Aeralyth named the storage address ${printable(url.origin)}, but this server only uses ${this.origins.join(" and ")}. If your storage has moved, ${
          this.configured
            ? "change AERALYTH_STORAGE_URL."
            : "restart this server."
        }`,
      );
    }
    this.origins.push(url.origin);
    this.log(
      `Encrypted files are stored at ${printable(url.origin)}. Set AERALYTH_STORAGE_URL to this address to never use another one.`,
    );
  }

  private readonly checkedLookup: LookupFunction = (
    hostname,
    options,
    callback,
  ) => {
    const family = { IPv4: 4, IPv6: 6 }[String(options.family)];
    const wanted = family ?? options.family ?? 0;
    void (async () => {
      const found = (await this.lookup(hostname)).filter(
        (item) => wanted === 0 || item.family === wanted,
      );
      if (found.length === 0) throw new Error(`${hostname} has no address.`);
      if (hostname !== this.apiHost) {
        await this.checkReach(
          hostname,
          found.map((item) => item.address),
        );
      }
      return found;
    })().then(
      (found) =>
        options.all
          ? callback(null, found)
          : callback(null, found[0].address, found[0].family),
      (error: NodeJS.ErrnoException) => callback(error, ""),
    );
  };

  private async checkReach(host: string, addresses: string[]): Promise<void> {
    const reaches = addresses.map(reachOf);
    const isPlain = this.origins.some((origin) => {
      const url = new URL(origin);
      return url.protocol === "http:" && hostOf(url) === host;
    });
    const isLocal =
      reaches.length > 0 && reaches.every((reach) => reach === "loopback");
    if (isPlain && !isLocal) {
      throw new StorageAddressError(
        `Aeralyth named the storage address http://${printable(host)}. Without HTTPS, only storage on this computer is used.`,
      );
    }
    if (
      !this.configured &&
      reaches.some((reach) => reach !== "public") &&
      (await this.reachOfApi()) === "public"
    ) {
      throw new StorageAddressError(
        `Aeralyth named a storage address inside a private network (${printable(host)}), so nothing was sent there. If your storage really is there, set AERALYTH_STORAGE_URL to its address.`,
      );
    }
  }

  private reachOfApi(): Promise<Reach> {
    this.apiReach ??= (async () => {
      if (isIP(this.apiHost)) return reachOf(this.apiHost);
      const found = await this.lookup(this.apiHost);
      const reaches = found.map((item) => reachOf(item.address));
      return reaches.find((reach) => reach !== "public") ?? "public";
    })().catch((): Reach => {
      this.apiReach = null;
      return "public";
    });
    return this.apiReach;
  }
}

/** A URL's host as the resolver and isIP want it, without brackets. */
function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, "");
}
