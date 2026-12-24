import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { isolatedOrigin } from "./arrival-load.mjs";
import {
  bytes,
  encryptedNode,
  hash,
  quote,
  sqlClient,
} from "./mixed-fixture.mjs";

// Times every mutation a person waits on, one request at a time, against a
// real API, PostgreSQL and S3 provider: upload init and publish, multipart,
// inline batches, folder creation, rename, move, trash, restore and delete.
//
// Loopback hides round trips, which is most of what these requests cost in
// production. Point the API at PostgreSQL and S3 through delaying proxies and
// set AERALYTH_PERF_PROXY_CONTROL to the port of one that answers each line
// with {"pg":{"trips":n},"s3":{"trips":n}}; the report then carries round
// trips per request beside the latency.
//
// Never point this at a deployed database: AERALYTH_PERF_ISOLATED=1 is required.
const env = process.env;
const origin = new URL(
  isolatedOrigin(env.AERALYTH_PERF_ORIGIN ?? "http://127.0.0.1:8080", env),
).origin;
const integer = (name, fallback, minimum, maximum) => {
  const value = Number(env[name] ?? fallback);
  assert.ok(
    Number.isSafeInteger(value) && value >= minimum && value <= maximum,
    `${name} must be an integer between ${minimum} and ${maximum}`,
  );
  return value;
};
const samples = integer("AERALYTH_PERF_SAMPLES", 15, 1, 500);
const warmup = integer("AERALYTH_PERF_WARMUP", 5, 0, 100);
const pauseMs = integer("AERALYTH_PERF_PAUSE_MS", 0, 0, 600_000);
const depth = integer("AERALYTH_PERF_DEPTH", 3, 1, 64);
const batch = integer("AERALYTH_PERF_BATCH", 100, 1, 256);
const only = (env.AERALYTH_PERF_ONLY ?? "").split(",").filter(Boolean);
const timeoutMs = integer("AERALYTH_PERF_TIMEOUT_MS", 30_000, 1_000, 300_000);
const partBytes = 32 * 1024 * 1024;
const publicationType = "application/vnd.aeralyth.vault-publication";

const sql = sqlClient(env, timeoutMs);
const prefix = `vw${randomBytes(10).toString("hex")}`;
const owner = `${prefix}owner`;
const csrf = randomBytes(32).toString("hex");
const token = randomBytes(32).toString("hex");
const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey
  .export({ format: "der", type: "spki" })
  .subarray(-32);
const rootKey = randomBytes(32);

const node = (parent, folder, extra = {}) =>
  encryptedNode({
    id: `fil_${prefix}${randomBytes(8).toString("hex")}`,
    parent: parent?.id ?? null,
    parentKey: parent?.nodeKey ?? rootKey,
    folder,
    privateKey: keys.privateKey,
    paddedBytes: folder ? 0 : 16_384,
    ...extra,
  });
const nextRecord = (previous, parent) =>
  node(parent, previous.folder, { id: previous.id, previous });

async function proxyCounters() {
  if (!env.AERALYTH_PERF_PROXY_CONTROL) return null;
  const socket = connect(Number(env.AERALYTH_PERF_PROXY_CONTROL), "127.0.0.1");
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  return {
    async read() {
      socket.write("read\n");
      return JSON.parse((await lines.next()).value);
    },
    close: () => socket.destroy(),
  };
}

async function api(path, { method = "POST", body, headers = {} } = {}) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {
      Accept: "application/json",
      Cookie: `aeralyth_session=${token}`,
      "X-CSRF-Token": csrf,
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `${method} ${path} returned HTTP ${response.status}: ${text.slice(0, 200)}`,
    );
  }
  return text ? JSON.parse(text) : null;
}
const json = (path, body) =>
  api(path, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const binary = (path, body) =>
  api(path, { body, headers: { "Content-Type": publicationType } });
const form = (path) =>
  api(path, {
    body: new URLSearchParams({ csrf_token: csrf, csrfToken: csrf }),
  });

const u32 = (value) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};
const sized = (value) => Buffer.concat([u32(value.length), value]);
const header = (kind) => Buffer.from([0x41, 0x56, 0x4c, 0x54, 1, kind, 0, 0]);
// The node publication without its eight-byte header and part count.
const record = (item) => item.publication.subarray(12);
const folderBatch = (items) =>
  Buffer.concat([header(5), u32(items.length), ...items.map(record)]);
const inlineBatch = (items) =>
  Buffer.concat([
    header(6),
    u32(items.length),
    ...items.flatMap((item) => [
      item.parent ? sized(Buffer.from(item.parent)) : u32(0xffff_ffff),
      u32(1),
      record(item),
      sized(item.ciphertext),
    ]),
  ]);
const withParts = (item, parts) =>
  Buffer.concat([
    header(1),
    u32(parts.length),
    ...parts.flatMap((part) => [
      u32(part.partNumber),
      sized(Buffer.from(part.etag)),
      sized(Buffer.from(part.checksumSha256)),
    ]),
    record(item),
  ]);

const initBody = (item, extra = {}) => ({
  nodeId: item.id,
  parentId: item.parent,
  entryType: "file",
  generationNumber: 1,
  generationId: item.generation.toString("base64url"),
  ciphertextLength: item.ciphertext.length,
  chunkCount: 1,
  checksumSha256: hash(item.ciphertext).toString("base64"),
  ...extra,
});

async function put(url, body, checksum) {
  const response = await fetch(url, {
    method: "PUT",
    body,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "Content-Type": "application/octet-stream",
      "x-amz-checksum-sha256": checksum,
    },
  });
  await response.body?.cancel();
  assert.ok(response.ok, `provider PUT returned HTTP ${response.status}`);
  return response.headers.get("etag");
}

async function publishInline(items) {
  for (let start = 0; start < items.length; start += 64) {
    const { results } = await binary(
      "/api/vault/uploads/inline",
      inlineBatch(items.slice(start, start + 64)),
    );
    assert.ok(
      results.every((result) => result.published),
      JSON.stringify(results.find((result) => !result.published)),
    );
  }
}

const mutateMany = async (action, items) => {
  const result = await json("/api/files/operations", {
    action,
    ids: items.map((item) => item.id),
  });
  assert.equal(result.completed.length, items.length, JSON.stringify(result));
};

const counters = await proxyCounters();
const report = {};
const recorded = new Map();

/** Times one request; everything around it is fixture work. */
async function timed(name, run) {
  if (pauseMs) await delay(pauseMs);
  const before = await counters?.read();
  const started = performance.now();
  const result = await run();
  const elapsed = performance.now() - started;
  const after = await counters?.read();
  if (!recorded.has(name)) recorded.set(name, []);
  recorded.get(name).push({
    ms: elapsed,
    pg: after ? after.pg.trips - before.pg.trips : null,
    s3: after ? after.s3.trips - before.s3.trips : null,
  });
  return result;
}

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

let seeded = false;
try {
  seeded = true;
  await sql(`BEGIN;
    INSERT INTO users (id, username, password_hash, role) VALUES (${quote(owner)}, ${quote(owner)}, 'fixture-only-no-login', 'user');
    INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at) VALUES (${quote(owner)}, ${quote(owner)}, ${bytes(hash(token))}, ${quote(csrf)}, now() + interval '12 hours');
    INSERT INTO user_vaults (user_id, kdf_algorithm, kdf_salt, kdf_operations, kdf_memory_bytes, kdf_output_bytes, password_wrapper_id, password_root_ciphertext, recovery_salt, recovery_wrapper_id, recovery_root_ciphertext, identity_record_id, identity_private_ciphertext)
    VALUES (${quote(owner)}, 'argon2id13', ${bytes(randomBytes(16))}, 3, 268435456, 32, ${bytes(randomBytes(16))}, ${bytes(randomBytes(48))}, ${bytes(randomBytes(16))}, ${bytes(randomBytes(16))}, ${bytes(randomBytes(48))}, ${bytes(randomBytes(16))}, ${bytes(randomBytes(96))});
    INSERT INTO vault_identity_keys (user_id, key_version, x25519_public_key, ed25519_public_key, fingerprint_sha256)
    VALUES (${quote(owner)}, 1, ${bytes(randomBytes(32))}, ${bytes(publicKey)}, ${bytes(hash(Buffer.from(owner), publicKey))});
    COMMIT;`);

  // Two sibling chains of folders: work happens at the bottom of the first,
  // moves go to the bottom of the second.
  const chain = [];
  const sibling = [];
  for (const list of [chain, sibling]) {
    for (let level = 0; level < depth; level++) {
      list.push(node(list.at(-1), true));
    }
    await binary("/api/vault/folders/batch", folderBatch(list));
  }
  const home = chain.at(-1);
  const away = sibling.at(-1);

  const scenarios = {
    async single() {
      const file = node(home, false);
      const plan = await timed("upload init", () =>
        json("/api/vault/uploads", initBody(file)),
      );
      await put(
        plan.contentUrl.url,
        file.ciphertext,
        hash(file.ciphertext).toString("base64"),
      );
      await timed("upload publish", () =>
        binary(`/api/vault/uploads/${plan.uploadId}/publish`, file.publication),
      );
      const renamed = nextRecord(file, home);
      await timed("rename", () =>
        binary(`/api/vault/nodes/${file.id}/records`, renamed.publication),
      );
      const moved = nextRecord(renamed, away);
      await timed("move", () =>
        binary(`/api/vault/nodes/${file.id}/move`, moved.publication),
      );
      await timed("favorite", () => form(`/api/files/${file.id}/favorite`));
      await timed("trash one", () => form(`/api/files/${file.id}/trash`));
      await timed("restore one", () => form(`/api/files/${file.id}/restore`));
      await form(`/api/files/${file.id}/trash`);
      await timed("delete one", () => form(`/api/files/${file.id}/delete`));
    },
    async folder() {
      const folder = node(home, true);
      await timed("create folder", () =>
        binary("/api/vault/folders/batch", folderBatch([folder])),
      );
      await mutateMany("trash", [folder]);
      await mutateMany("delete", [folder]);
    },
    async inline() {
      const one = [node(home, false)];
      await timed("inline upload, 1 file", () => publishInline(one));
      const many = Array.from({ length: 32 }, () => node(home, false));
      await timed("inline upload, 32 files", () => publishInline(many));
      await mutateMany("trash", [...one, ...many]);
      await mutateMany("delete", [...one, ...many]);
    },
    async multipart() {
      const file = node(home, false, { paddedBytes: partBytes + 8192 });
      const body = initBody(file);
      delete body.checksumSha256;
      // Nine 4 MiB chunks in two parts.
      body.chunkCount = 9;
      const plan = await timed("multipart init", () =>
        json("/api/vault/uploads", body),
      );
      const parts = [0, 1].map((index) => {
        const content = file.ciphertext.subarray(
          index * partBytes,
          (index + 1) * partBytes,
        );
        return {
          partNumber: index + 1,
          content,
          checksumSha256: hash(content).toString("base64"),
        };
      });
      const urls = await timed("multipart presign, 2 parts", () =>
        json(`/api/vault/uploads/${plan.uploadId}/parts`, {
          parts: parts.map(({ partNumber, checksumSha256 }) => ({
            partNumber,
            checksumSha256,
          })),
        }),
      );
      for (const [index, part] of parts.entries()) {
        part.etag = await put(
          urls.parts[index].url,
          part.content,
          part.checksumSha256,
        );
      }
      await timed("multipart publish", () =>
        binary(
          `/api/vault/uploads/${plan.uploadId}/publish`,
          withParts(file, parts),
        ),
      );
      await mutateMany("trash", [file]);
      await mutateMany("delete", [file]);
    },
    async batch() {
      const files = Array.from({ length: batch }, () => node(home, false));
      await publishInline(files);
      await timed(`trash ${batch}`, () => mutateMany("trash", files));
      await timed(`restore ${batch}`, () => mutateMany("restore", files));
      await mutateMany("trash", files);
      await timed(`delete ${batch}`, () => mutateMany("delete", files));
    },
  };
  for (const [name, run] of Object.entries(scenarios)) {
    if (only.length && !only.includes(name)) continue;
    // Batches and multi-megabyte uploads are slow to prepare.
    const heavy = name === "batch" || name === "multipart";
    const repeat = heavy ? Math.max(1, Math.ceil(samples / 2)) : samples;
    for (let index = 0; index < warmup; index++) await run();
    recorded.clear();
    for (let index = 0; index < repeat; index++) await run();
    for (const [step, values] of recorded) {
      report[step] = {
        samples: values.length,
        ms: Number(median(values.map((value) => value.ms)).toFixed(2)),
        minimumMs: Number(
          Math.min(...values.map((value) => value.ms)).toFixed(2),
        ),
        ...(counters && {
          databaseRoundTrips: median(values.map((value) => value.pg)),
          storageRoundTrips: median(values.map((value) => value.s3)),
        }),
      };
    }
    recorded.clear();
  }

  const settled = JSON.parse(
    await sql(`SELECT json_build_object(
      'unfinished', (SELECT count(*) FROM vault_uploads WHERE owner_id = ${quote(owner)} AND status NOT IN ('published', 'aborted')),
      'files', (SELECT count(*) FROM files WHERE owner_id = ${quote(owner)} AND entry_type = 'file'),
      'pendingUploads', (SELECT pending_uploads FROM user_storage_usage WHERE owner_id = ${quote(owner)}),
      'reservedBytes', (SELECT reserved_bytes FROM user_storage_usage WHERE owner_id = ${quote(owner)}),
      'usedBytes', (SELECT used_bytes FROM user_storage_usage WHERE owner_id = ${quote(owner)})
    );`),
  );
  assert.deepEqual(
    settled,
    {
      unfinished: 0,
      files: 0,
      pendingUploads: 0,
      reservedBytes: 0,
      usedBytes: 0,
    },
    "the ledger did not settle",
  );
  console.log(
    JSON.stringify({ origin, depth, warmup, pauseMs, report }, null, 2),
  );
} finally {
  counters?.close();
  if (seeded) {
    await sql(`BEGIN;
      UPDATE vault_uploads SET write_expires_at = NULL WHERE owner_id = ${quote(owner)};
      INSERT INTO storage_deletion_jobs (object_key)
      SELECT object_key FROM vault_uploads WHERE owner_id = ${quote(owner)} AND object_key IS NOT NULL
      ON CONFLICT (object_key) DO UPDATE SET available_at = now(), recheck_at = NULL;
      DELETE FROM users WHERE id = ${quote(owner)};
      DELETE FROM realtime_outbox WHERE user_id = ${quote(owner)};
      DELETE FROM realtime_events WHERE user_id = ${quote(owner)};
      COMMIT;`);
  }
}
