import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EncryptedMediaFile } from "@/features/vault/media-stream";
import {
  VAULT_CRYPTO_CHUNK_BYTES,
  type VaultDownloadPlan,
  type VaultManifest,
} from "@/features/vault/protocol";
import type { VaultCryptoClient } from "@/features/vault/vault-client";

vi.mock("@/features/vault/vault-api", () => ({
  getVaultDownloadPlan: vi.fn(),
}));

const CHUNKS = 6;
const LAST_CHUNK_BYTES = 1000;
const CIPHER_CHUNK = VAULT_CRYPTO_CHUNK_BYTES + 16;
const total = (CHUNKS - 1) * CIPHER_CHUNK + LAST_CHUNK_BYTES + 16;
const size = (CHUNKS - 1) * VAULT_CRYPTO_CHUNK_BYTES + LAST_CHUNK_BYTES;

const plan = {
  nodeId: "node",
  entryType: "file",
  ciphertextLength: total,
  chunkCount: CHUNKS,
  downloadUrl: "https://storage.invalid/object",
} as VaultDownloadPlan;
const manifest = {
  entryType: "file",
  plaintextBytes: size,
  mimeType: "video/mp4",
} as VaultManifest;

/** Requests the file made, each serving one crypto chunk per `deliver`. */
type Request = { first: number; end: number; signal: AbortSignal };
let requests: Request[];
let deliver: (chunks: number) => void;
let decrypted: number[];

function fakeClient(overrides: Partial<VaultCryptoClient> = {}) {
  return {
    startDecryption: vi.fn(async () => ({ sessionId: "session", manifest })),
    decryptChunk: vi.fn(async (_id: string, index: number) => {
      decrypted.push(index);
      const bytes =
        index === CHUNKS - 1 ? LAST_CHUNK_BYTES : VAULT_CRYPTO_CHUNK_BYTES;
      return {
        plaintext: new Uint8Array(bytes).fill(index + 1).buffer,
        plaintextBytes: bytes,
      };
    }),
    finalizeDecryption: vi.fn(async () => undefined),
    abortDecryption: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as VaultCryptoClient;
}

beforeEach(() => {
  requests = [];
  decrypted = [];
  let allowance = 0;
  let wake = Promise.withResolvers<void>();
  deliver = (chunks) => {
    allowance += chunks;
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range");
      const [start, last] = range
        ? range.slice("bytes=".length).split("-").map(Number)
        : [0, total - 1];
      const signal = init.signal as AbortSignal;
      requests.push({
        first: start / CIPHER_CHUNK,
        end: Math.ceil((last + 1) / CIPHER_CHUNK),
        signal,
      });
      let at = start;
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            while (allowance === 0 && !signal.aborted) {
              await Promise.race([
                wake.promise,
                new Promise((resolve) =>
                  signal.addEventListener("abort", resolve, { once: true }),
                ),
              ]);
            }
            if (signal.aborted) {
              controller.error(signal.reason);
              return;
            }
            allowance -= 1;
            const bytes = Math.min(CIPHER_CHUNK, last + 1 - at);
            at += bytes;
            controller.enqueue(new Uint8Array(bytes));
            if (at > last) controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, {
        status: range ? 206 : 200,
        headers: range
          ? { "Content-Range": `bytes ${start}-${last}/${total}` }
          : {},
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const at = (chunk: number, offset = 0) =>
  chunk * VAULT_CRYPTO_CHUNK_BYTES + offset;
const firstByte = async (blob: Blob) =>
  new Uint8Array(await blob.slice(0, 1).arrayBuffer())[0];

describe("a media file that is still downloading", () => {
  it("answers from the first chunk before the rest has arrived", async () => {
    const media = new EncryptedMediaFile({
      plan,
      manifest,
      client: fakeClient(),
    });
    const read = media.read(10);
    deliver(1);

    const { blob, start } = await read;
    expect(start).toBe(10);
    expect(blob.size).toBe(VAULT_CRYPTO_CHUNK_BYTES - 10);
    expect(await firstByte(blob)).toBe(1);
    media.close();
    await expect(media.verified).rejects.toMatchObject({ name: "AbortError" });
  });

  it("fetches the position a player jumps to before anything else", async () => {
    const media = new EncryptedMediaFile({
      plan,
      manifest,
      client: fakeClient(),
    });
    const first = media.read(0);
    deliver(1);
    await first;

    const seek = media.read(at(4, 5));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0].signal.aborted).toBe(true);
    expect(requests[1]).toMatchObject({ first: 4, end: 6 });
    deliver(1);
    expect(await firstByte((await seek).blob)).toBe(5);

    // The rest follows from there, then the part that was skipped. Every
    // chunk is decrypted once, and only then is the whole file verified.
    deliver(CHUNKS);
    const whole = await media.verified;
    expect(whole.size).toBe(size);
    expect(whole.type).toBe("video/mp4");
    expect([...decrypted].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(decrypted.slice(0, 3)).toEqual([0, 4, 5]);
    for (const chunk of [0, 1, 4, 5])
      expect(await firstByte(whole.slice(at(chunk)))).toBe(chunk + 1);
  });

  it("keeps one request while a player reads at the pace of the download", async () => {
    // Decryption finishes only after the next chunk has begun to arrive.
    const client = fakeClient();
    const { decryptChunk } = client;
    client.decryptChunk = vi.fn(
      async (...input: Parameters<VaultCryptoClient["decryptChunk"]>) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return decryptChunk(...input);
      },
    );
    const media = new EncryptedMediaFile({ plan, manifest, client });
    for (let chunk = 0; chunk < CHUNKS; chunk += 1) {
      const read = media.read(at(chunk));
      deliver(1);
      expect(await firstByte((await read).blob)).toBe(chunk + 1);
    }
    await media.verified;
    expect(requests).toHaveLength(1);
  });

  it("finishes a chunk one reader waits for before serving another", async () => {
    const media = new EncryptedMediaFile({
      plan,
      manifest,
      client: fakeClient(),
    });
    const video = media.read(0);
    const audio = media.read(at(3));
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    deliver(1);
    await video;
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].first).toBe(3);
    deliver(1);
    await audio;
    media.close();
  });

  it("drops a position the player has given up on", async () => {
    const media = new EncryptedMediaFile({
      plan,
      manifest,
      client: fakeClient(),
    });
    const abandoned = new AbortController();
    const first = media.read(0, undefined, abandoned.signal);
    first.catch(() => undefined);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const seek = media.read(at(4));
    abandoned.abort();

    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].first).toBe(4);
    deliver(1);
    await seek;
    media.close();
  });

  it("serves neighbouring chunks together and stops at the requested end", async () => {
    const media = new EncryptedMediaFile({
      plan,
      manifest,
      client: fakeClient(),
    });
    deliver(CHUNKS);
    await media.verified;

    expect((await media.read(at(1))).blob.size).toBe(size - at(1));
    expect((await media.read(at(1, 7), at(2, 3))).blob.size).toBe(
      VAULT_CRYPTO_CHUNK_BYTES - 4,
    );
    await expect(media.read(size)).rejects.toThrow("outside the file");
  });

  it("rejects when the complete file does not match its signed root", async () => {
    const invalid = new Error("The encrypted file Merkle root is invalid.");
    const media = new EncryptedMediaFile({
      plan,
      manifest,
      client: fakeClient({
        finalizeDecryption: vi.fn(async () => {
          throw invalid;
        }),
      }),
    });
    deliver(CHUNKS);
    await expect(media.verified).rejects.toBe(invalid);
  });

  it("reports a chunk that fails authentication to everyone waiting", async () => {
    const forged = new Error("Encrypted file authentication failed.");
    const abortDecryption = vi.fn(async () => undefined);
    const media = new EncryptedMediaFile({
      plan,
      manifest,
      client: fakeClient({
        abortDecryption,
        decryptChunk: vi.fn(async () => {
          throw forged;
        }),
      }),
    });
    const read = media.read(0);
    deliver(1);
    await expect(read).rejects.toBe(forged);
    await expect(media.verified).rejects.toBe(forged);
    await expect(media.read(at(2))).rejects.toBe(forged);
    expect(abortDecryption).toHaveBeenCalledWith("session");
  });
});
