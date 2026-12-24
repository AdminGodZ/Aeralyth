import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ResumableDownload } from "@/features/vault/resumable-download";
import { putStorageObject } from "@/features/vault/storage-put";
import { createKeepAliveFetch } from "@/mcp/keep-alive";
import {
  type AddressLookup,
  parseStorageOrigins,
  reachOf,
  StorageGuard,
} from "@/mcp/storage-address";

const HOSTS: Record<string, string> = {
  "vault.example": "93.184.216.34",
  "vault.home": "192.168.1.5",
  "bucket.example": "93.184.216.35",
  "bucket.home": "192.168.1.6",
  localhost: "127.0.0.1",
  "minio.test": "127.0.0.1",
};
const lookup = vi.fn<AddressLookup>(async (host) => {
  if (!HOSTS[host]) throw new Error(`${host} not found`);
  return [{ address: HOSTS[host], family: 4 }];
});

function guarded(apiOrigin: string, allowedOrigins: string[] = []) {
  const sent: string[] = [];
  const log = vi.fn();
  const guard = new StorageGuard({ apiOrigin, allowedOrigins, lookup, log });
  const send = guard.fetchThrough((async (input, init) => {
    sent.push(`${init?.redirect} ${input}`);
    return new Response("ok");
  }) as typeof fetch);
  return { send, sent, log };
}

describe("reachOf", () => {
  it.each([
    ["127.0.0.1", "loopback"],
    ["127.9.9.9", "loopback"],
    ["::1", "loopback"],
    ["::ffff:127.0.0.1", "loopback"],
    ["64:ff9b::7f00:1", "loopback"],
    ["0.0.0.0", "private"],
    ["::", "private"],
    ["10.1.2.3", "private"],
    ["100.100.1.1", "private"],
    ["169.254.10.1", "private"],
    ["172.31.0.1", "private"],
    ["192.168.1.1", "private"],
    ["224.0.0.251", "private"],
    ["fd12::1", "private"],
    ["fe80::1", "private"],
    ["::ffff:c0a8:101", "private"],
    ["64:ff9b::a00:1", "private"],
    ["172.32.0.1", "public"],
    ["93.184.216.34", "public"],
    ["64:ff9b::5db8:d822", "public"],
    ["2606:4700::1111", "public"],
  ])("says that %s is %s", (address, reach) => {
    expect(reachOf(address)).toBe(reach);
  });
});

describe("StorageGuard", () => {
  it("stays with the first storage address and follows no redirect", async () => {
    const { send, sent, log } = guarded("https://vault.example");
    await send("https://bucket.example/one?signature=1");
    await send("https://bucket.example/two", { redirect: "follow" });
    await expect(send("https://other.example/three")).rejects.toThrow(
      /named the storage address https:\/\/other\.example, but this server only uses https:\/\/bucket\.example\. .*restart/u,
    );
    await expect(send("https://bucket.example:8443/x")).rejects.toThrow();
    expect(sent).toEqual([
      "manual https://bucket.example/one?signature=1",
      "manual https://bucket.example/two",
    ]);
    expect(log).toHaveBeenCalledOnce();
  });

  it("uses only configured addresses", async () => {
    const allowed = parseStorageOrigins(
      "https://bucket.example/path, https://bucket.home",
    );
    const { send, sent, log } = guarded("https://vault.example", allowed);
    await expect(send("https://other.example/x")).rejects.toThrow(
      /change AERALYTH_STORAGE_URL/u,
    );
    await send("https://bucket.example/x");
    // The owner said that this one is in their network.
    await send("https://bucket.home/x");
    expect(sent).toHaveLength(2);
    expect(log).not.toHaveBeenCalled();
    expect(parseStorageOrigins(undefined)).toEqual([]);
    expect(() => parseStorageOrigins("bucket.example")).toThrow(/https/u);
  });

  it.each([
    "http://bucket.example/x",
    "http://127.0.0.1:631/x",
    "http://minio.test:9000/x",
    "https://127.0.0.1/x",
    "https://0x7f.1/x",
    "https://[::1]/x",
    "https://[::ffff:10.0.0.1]/x",
    "https://192.168.1.1/x",
    "https://169.254.10.1/x",
    "https://bucket.home/x",
    "file:///etc/hosts",
    "data:,x",
  ])("sends nothing to %s for an API on the internet", async (url) => {
    const { send, sent } = guarded("https://vault.example");
    await expect(send(url)).rejects.toThrow(/storage address/u);
    expect(sent).toEqual([]);
  });

  it("uses storage in the network an API is in, over HTTPS", async () => {
    const { send, sent } = guarded("https://vault.home");
    await send("https://bucket.home/x");
    expect(sent).toHaveLength(1);
    await expect(
      guarded("https://vault.home").send("http://bucket.home/x"),
    ).rejects.toThrow(/Without HTTPS/u);
  });

  it("uses plain HTTP on this computer for an API on it", async () => {
    for (const origin of ["http://127.0.0.1:9000", "http://minio.test:9000"]) {
      const { send, sent } = guarded("http://127.0.0.1:18080");
      await send(`${origin}/x`);
      expect(sent).toEqual([`manual ${origin}/x`]);
    }
  });
});

describe("requests to storage", () => {
  let server: Server | null = null;
  const requests: string[] = [];
  let port = 0;

  beforeAll(async () => {
    // Node sets up its fetch, and the agent class with it, on first use.
    await fetch("data:,");
  });
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = null;
    requests.length = 0;
    vi.unstubAllGlobals();
  });

  async function storage(apiOrigin: string) {
    server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      request.resume();
      if (request.url === "/moved") {
        response.writeHead(307, { Location: "/elsewhere" }).end();
      } else response.end("stored");
    });
    await new Promise<void>((resolve) =>
      server?.listen(0, "127.0.0.1", resolve),
    );
    port = (server.address() as AddressInfo).port;
    const guard = new StorageGuard({ apiOrigin, lookup });
    const send = createKeepAliveFetch({
      createAgent: () => {
        const agent = guard.createAgent();
        expect(agent).not.toBeNull();
        return agent;
      },
    });
    // The first request, as signing in is, makes the agent.
    await send(`http://127.0.0.1:${port}/first`);
    requests.length = 0;
    vi.stubGlobal("fetch", guard.fetchThrough(send));
  }

  const put = (path: string) =>
    putStorageObject({
      url: `http://minio.test:${port}${path}`,
      body: Uint8Array.of(1),
      headers: {},
      signal: new AbortController().signal,
    });

  it("checks the address a connection is made to", async () => {
    await storage("http://localhost");
    expect((await put("/part")).status).toBe(200);
    expect(requests).toEqual(["PUT /part"]);
  });

  it("makes no connection to this computer for an API elsewhere", async () => {
    await storage("https://vault.example");
    await expect(put("/part")).rejects.toMatchObject({
      name: "StorageAddressError",
      networkFailure: false,
    });
    expect(requests).toEqual([]);
  });

  it("wants HTTPS for storage on the host of the API as well", async () => {
    const guard = new StorageGuard({
      apiOrigin: "https://vault.example",
      lookup,
    });
    expect(guard.createAgent()).not.toBeNull();
    const send = vi.fn(async () => new Response("ok"));
    const request = guard.fetchThrough(send as unknown as typeof fetch);
    await expect(request("http://vault.example/x")).rejects.toThrow(
      /Without HTTPS/u,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("ends an upload and a download that are sent elsewhere", async () => {
    await storage("http://localhost");
    await expect(put("/moved")).rejects.toMatchObject({ status: 307 });
    const download = (url: string) =>
      new ResumableDownload(
        { downloadUrl: url, ciphertextLength: 6 } as never,
        6,
        undefined,
        undefined,
        { renewPlan: () => Promise.reject(new Error("Asked for a new plan")) },
      ).open();
    await expect(download(`http://minio.test:${port}/moved`)).rejects.toThrow(
      "failed with status 307",
    );
    await expect(download("https://bucket.example/x")).rejects.toThrow(
      /named the storage address/u,
    );
    expect(requests).toEqual(["PUT /moved", "GET /moved"]);
  });
});
