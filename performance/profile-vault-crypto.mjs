// Run after worker:build. Uses the emitted browser worker in Node's production
// worker harness, with transferable buffers and no network or storage adapter.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const { outputFiles } = await build({
  bundle: true,
  entryPoints: [resolve(root, "src/features/vault/cbor.ts")],
  platform: "node",
  format: "esm",
  write: false,
});
const { decodeBootstrap } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);
const chunkBytes = 4194304;
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const manifest = await readFile(
  resolve(root, "src/generated/worker-assets.ts"),
  "utf8",
);
const url = manifest.match(/\/workers\/vault\.[a-f0-9]+\.worker\.js/u)[0];
const worker = new Worker(
  resolve(root, "scripts/test-fixtures/production-worker-host.mjs"),
  {
    workerData: {
      modulePath: resolve(root, `public${url}`),
      url: `http://localhost${url}`,
    },
  },
);
const pending = new Map();
let id = 0;
function call(message, transfer = []) {
  return new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    worker.postMessage({ ...message, id }, transfer);
  });
}
async function chunks(count, width, run) {
  let index = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (index < count) await run(index++);
    }),
  );
}
try {
  await once(worker, "message");
  worker.on("message", (message) => {
    if (message.progress) return;
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (message.ok) request.resolve(message.result.result);
    else request.reject(new Error(message.error));
  });
  const {
    payload: { identity },
  } = await call({ type: "setup", password: "isolated-crypto-profile" });
  const width = Number(process.env.AERALYTH_CRYPTO_WIDTH ?? 3);
  assert.ok([1, 2, 3].includes(width));
  for (const mib of [16, 256, 1024]) {
    const plaintextBytes = mib * 1024 * 1024;
    const start = performance.now();
    const session = await call({
      type: "startEncryption",
      input: {
        parentId: null,
        entryType: "file",
        name: "profile.bin",
        mimeType: null,
        plaintextBytes,
        lastModified: 0,
      },
    });
    const data = [];
    await chunks(session.chunkCount, width, async (chunkIndex) => {
      const plaintext = new Uint8Array(
        Math.max(
          0,
          Math.min(chunkBytes, plaintextBytes - chunkIndex * chunkBytes),
        ),
      ).fill(chunkIndex % 251);
      const result = await call(
        {
          type: "encryptChunk",
          sessionId: session.sessionId,
          chunkIndex,
          plaintext: plaintext.buffer,
        },
        [plaintext.buffer],
      );
      data[chunkIndex] = result.ciphertext;
    });
    const { record, ...complete } = await call({
      type: "finalizeEncryption",
      sessionId: session.sessionId,
    });
    const encryptMs = performance.now() - start;
    const bootstrap = decodeBootstrap(record.bootstrapCbor);
    const plan = {
      ...complete,
      entryType: "file",
      cryptoChunkBytes: chunkBytes,
      ciphertextMerkleRoot: b64(bootstrap.ciphertextMerkleRoot),
      bootstrapCbor: b64(record.bootstrapCbor),
      bootstrapSignature: b64(record.bootstrapSignature),
      encryptedManifest: b64(record.encryptedManifest),
      wrappers: record.wrappers.map(b64),
      signerKeyVersion: identity.keyVersion,
      signerEd25519PublicKey: identity.ed25519PublicKey,
      recordHash: createHash("sha256")
        .update(record.bootstrapCbor)
        .update(record.bootstrapSignature)
        .digest("base64url"),
      share: null,
      downloadUrl: null,
    };
    const readStart = performance.now();
    const { sessionId } = await call({ type: "startDecryption", plan });
    let bytes = 0;
    await chunks(session.chunkCount, width, async (chunkIndex) => {
      const ciphertext = data[chunkIndex];
      const result = await call(
        { type: "decryptChunk", sessionId, chunkIndex, ciphertext },
        [ciphertext],
      );
      bytes += result.plaintextBytes;
      if (result.plaintextBytes)
        assert.equal(new Uint8Array(result.plaintext)[0], chunkIndex % 251);
    });
    await call({ type: "finalizeDecryption", sessionId });
    assert.equal(bytes, plaintextBytes);
    const decryptMs = performance.now() - readStart;
    console.log(
      JSON.stringify({
        mib,
        width,
        encryptMs,
        decryptMs,
        encryptMiBps: Math.round((mib * 1000) / encryptMs),
        decryptMiBps: Math.round((mib * 1000) / decryptMs),
      }),
    );
  }
} finally {
  await worker.terminate();
}
