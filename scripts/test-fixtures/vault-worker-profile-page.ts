import { decodeBootstrap } from "@/features/vault/cbor";
import { sha256Parts, toBase64Url } from "@/features/vault/protocol";

// biome-ignore lint/suspicious/noExplicitAny: a measurement page, not app code.
type Any = any;
type Call = (message: Any, transfer?: Transferable[]) => Promise<Any>;

const PASSWORD = "isolated-worker-profile";
const BINDING = "profile-session-binding";
const RESUME_ID = `vrs_${"A".repeat(24)}`;

function open(name: string): { call: Call; close(): void } {
  const worker = new Worker(`/${name}`, { type: "module" });
  const pending = new Map<number, { resolve: Any; reject: Any }>();
  let id = 0;
  worker.onmessage = ({ data }) => {
    if (data.progress) return;
    const request = pending.get(data.id);
    pending.delete(data.id);
    if (data.ok) request?.resolve(data.result.result ?? data.result);
    else request?.reject(new Error(data.error));
  };
  worker.onerror = (event) => {
    for (const { reject } of pending.values()) reject(new Error(event.message));
  };
  return {
    call: (message, transfer = []) =>
      new Promise((resolve, reject) => {
        id += 1;
        pending.set(id, { resolve, reject });
        worker.postMessage({ ...message, id }, transfer);
      }),
    close: () => worker.terminate(),
  };
}

async function planOf(complete: Any, entryType: string, identity: Any) {
  const { record, ...head } = complete;
  const bootstrap = decodeBootstrap(record.bootstrapCbor);
  return {
    ...head,
    entryType,
    cryptoChunkBytes: 4 * 1024 * 1024,
    ciphertextMerkleRoot: toBase64Url(bootstrap.ciphertextMerkleRoot),
    bootstrapCbor: toBase64Url(record.bootstrapCbor),
    bootstrapSignature: toBase64Url(record.bootstrapSignature),
    encryptedManifest: toBase64Url(record.encryptedManifest),
    wrappers: record.wrappers.map(toBase64Url),
    signerKeyVersion: identity.keyVersion,
    signerEd25519PublicKey: identity.ed25519PublicKey,
    recordHash: toBase64Url(
      await sha256Parts(record.bootstrapCbor, record.bootstrapSignature),
    ),
    share: null,
  };
}

const median = (values: number[]) => {
  const sorted = [...values].sort((left, right) => left - right);
  return Math.round(sorted[Math.floor(sorted.length / 2)] * 100) / 100;
};

(window as Any).profileVaultWorkers = async (input: {
  variants: string[];
  concurrency: Record<string, number>;
  sizes: number[];
  rounds: number;
}) => {
  const samples = new Map<string, number[]>();
  const time = async <T>(metric: string, run: () => Promise<T>) => {
    const started = performance.now();
    const value = await run();
    const row = samples.get(metric) ?? [];
    row.push(performance.now() - started);
    samples.set(metric, row);
    return value;
  };

  // One vault and one folder of files, made by the first worker for them all.
  const maker = open(input.variants[0]);
  const { payload } = await maker.call({ type: "setup", password: PASSWORD });
  const { identity } = payload;
  const material = { ...payload, vaultVersion: 1, accountState: null };
  await maker.call({
    type: "persistSession",
    sessionId: RESUME_ID,
    sessionBinding: BINDING,
    expiresAt: Date.now() + 3_600_000,
    vaultVersion: 1,
  });
  const started = await maker.call({
    type: "startEncryption",
    input: {
      parentId: null,
      entryType: "folder",
      name: "Folder",
      mimeType: null,
      plaintextBytes: 0,
      lastModified: 0,
    },
  });
  const folder = await planOf(
    await maker.call({
      type: "finalizeEncryption",
      sessionId: started.sessionId,
    }),
    "folder",
    identity,
  );
  const inlineInput = (index: number) => ({
    parentId: folder.nodeId,
    entryType: "file",
    name: `Holiday picture ${index}.jpg`,
    mimeType: "image/jpeg",
    plaintextBytes: 2048,
    lastModified: 1_700_000_000_000 + index,
  });
  const inline = (call: Call, index: number) => {
    const plaintext = new ArrayBuffer(2048);
    return call(
      { type: "encryptInline", input: inlineInput(index), plaintext },
      [plaintext],
    );
  };
  const plans: Any[] = [];
  const most = Math.max(...input.sizes);
  for (let index = 0; index < most; index += 50) {
    const made = await Promise.all(
      Array.from({ length: Math.min(50, most - index) }, (_, offset) =>
        inline(maker.call, index + offset),
      ),
    );
    for (const { complete } of made)
      plans.push(await planOf(complete, "file", identity));
  }
  maker.close();

  const resume = (call: Call) =>
    call({
      type: "resume",
      sessionId: RESUME_ID,
      sessionBinding: BINDING,
      material,
    });
  const openPlans = (call: Call, name: string, page: Any[]) =>
    call({
      type: "openMetadataPlans",
      plans: page,
      concurrency: input.concurrency[name],
      priorityCount: 24,
    });

  const snapshotOf = (plan: Any) => ({
    nodeId: plan.nodeId,
    parentId: plan === folder ? null : folder.nodeId,
    depth: plan === folder ? 0 : 1,
    entryType: plan.entryType,
    generationNumber: plan.generationNumber,
    generationId: plan.generationId,
    recordVersion: plan.recordVersion,
    recordHash: plan.recordHash,
  });
  const shared = [folder, ...plans.slice(0, 500)];
  const shareFolder = (call: Call) =>
    call({
      type: "createShareLinkMaterial",
      input: {
        shareId: "shr_profileprofile",
        rootNodeId: folder.nodeId,
        senderId: "usr_profile",
        nodes: shared.map(snapshotOf),
        plans: shared.map((metadata) => ({
          snapshot: snapshotOf(metadata),
          metadata,
        })),
      },
    });

  // Round zero warms the HTTP and code caches and is thrown away.
  for (let round = 0; round <= input.rounds; round += 1) {
    if (round === 1) samples.clear();
    for (const name of round % 2
      ? input.variants
      : input.variants.toReversed()) {
      let worker = await time(`${name}|start to first answer`, async () => {
        const next = open(name);
        await next.call({ type: "clearShareContextCache", cacheKey: "" });
        return next;
      });
      worker.close();
      worker = await time(`${name}|start to resumed vault`, async () => {
        const next = open(name);
        const { resumed } = await resume(next.call);
        if (!resumed) throw new Error("The vault did not resume.");
        return next;
      });
      await openPlans(worker.call, name, [folder]);
      for (const size of input.sizes) {
        const results = await time(`${name}|open ${size} names`, () =>
          openPlans(worker.call, name, plans.slice(0, size)),
        );
        const failed = results.results.find(
          (result: Any) => result.status !== "ready",
        );
        if (failed) throw new Error(failed.error);
      }
      await time(`${name}|encrypt 100 small files`, () =>
        Promise.all(
          Array.from({ length: 100 }, (_, index) => inline(worker.call, index)),
        ),
      );
      await time(`${name}|rename 50 files`, () =>
        Promise.all(
          plans.slice(0, 50).map((plan) =>
            worker.call({
              type: "renameNode",
              input: { plan, name: "Renamed.jpg" },
            }),
          ),
        ),
      );
      await time(`${name}|prepare a link to ${shared.length - 1} files`, () =>
        shareFolder(worker.call),
      );
      worker.close();
      if (round < 2) {
        const unlocking = open(name);
        await time(`${name}|unlock with password`, () =>
          unlocking.call({ type: "unlock", password: PASSWORD, material }),
        );
        unlocking.close();
      }
    }
  }
  return [...samples].map(([key, values]) => {
    const [variant, metric] = key.split("|");
    return {
      metric,
      variant,
      medianMs: median(values),
      minMs: Math.round(Math.min(...values) * 100) / 100,
      samples: values.length,
    };
  });
};
