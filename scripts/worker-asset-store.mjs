import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const assetPattern =
  /^(?:vault|folder-zip|upload-checksum|zip-codec|zip-module)\.([a-f0-9]{64})\.(?:worker\.js|wasm)$/u;
// A session, and with it an open tab, lasts at most this long.
const SESSION_DAYS = 30;
// A build is released at most this long after it wrote down what it replaces.
const RELEASE_DAYS = 7;
const dayMs = 24 * 60 * 60 * 1000;

function verifyAsset(fileName, bytes) {
  const match = assetPattern.exec(fileName);
  if (!match || createHash("sha256").update(bytes).digest("hex") !== match[1]) {
    throw new Error(
      `Worker asset does not match its immutable name: ${fileName}`,
    );
  }
}

async function writeImmutable(path, bytes) {
  try {
    await writeFile(path, bytes, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (!(await readFile(path)).equals(bytes)) {
      throw new Error(`Refusing to replace an immutable worker asset: ${path}`);
    }
  }
}

export async function publishWorkerAsset(root, fileName, bytes) {
  verifyAsset(fileName, bytes);
  const archiveDirectory = resolve(root, "deployment/worker-assets");
  const publicDirectory = resolve(root, "public/workers");
  await mkdir(archiveDirectory, { recursive: true });
  await mkdir(publicDirectory, { recursive: true });
  // Check in this deterministic, compressed release artifact. Fresh Docker builds
  // restore it, so compatibility does not depend on a builder or CDN cache.
  const archivedPath = resolve(archiveDirectory, `${fileName}.gz`);
  try {
    const retained = await decompress(await readFile(archivedPath));
    if (!retained.equals(bytes)) {
      throw new Error(`Archived worker contents changed: ${fileName}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await writeImmutable(archivedPath, await compress(bytes, { level: 9 }));
  }
  await writeImmutable(resolve(publicDirectory, fileName), bytes);
}

export async function restoreWorkerAssets(root) {
  const publicDirectory = resolve(root, "public/workers");
  await mkdir(publicDirectory, { recursive: true });
  for (const fileName of await archivedWorkerAssets(root)) {
    const bytes = await decompress(
      await readFile(
        resolve(root, "deployment/worker-assets", `${fileName}.gz`),
      ),
    );
    verifyAsset(fileName, bytes);
    await writeImmutable(resolve(publicDirectory, fileName), bytes);
  }
}

/** The names of all archived assets, without the `.gz`. */
export async function archivedWorkerAssets(root) {
  const archiveDirectory = resolve(root, "deployment/worker-assets");
  await mkdir(archiveDirectory, { recursive: true });
  return (await readdir(archiveDirectory))
    .filter((name) => name.endsWith(".gz"))
    .map((name) => name.slice(0, -3))
    .sort();
}

/** The names the generated manifests refer to: what this release uses. */
export async function currentWorkerAssets(root) {
  const sources = await Promise.all(
    ["worker-assets.ts", "zip-assets.ts"].map((manifest) =>
      readFile(resolve(root, "src/generated", manifest), "utf8"),
    ),
  );
  return sources.flatMap((source) =>
    [...source.matchAll(/"\/workers\/([^"/]+)"/gu)].map(([, name]) => name),
  );
}

const supersededPath = (root) =>
  resolve(root, "deployment/worker-assets/superseded.json");

/** When each asset that is no longer current was replaced, as YYYY-MM-DD. */
export async function readSuperseded(root) {
  try {
    return JSON.parse(await readFile(supersededPath(root), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return {};
  }
}

function isOlder(date, days, now) {
  return new Date(now) - new Date(date) > days * dayMs;
}

/** Whether nothing that still runs can ask for an asset replaced on `date`. */
function isOutdated(date, now) {
  return isOlder(date, SESSION_DAYS + RELEASE_DAYS, now);
}

/**
 * Notes which archived assets this release replaces and drops those replaced
 * long before the latest one. Age is measured from that date and not from
 * today, so building the same commit again later gives the same archive. The
 * list keeps the dates of dropped assets as the reason they are gone.
 */
export async function retireWorkerAssets(root, today) {
  const current = new Set(await currentWorkerAssets(root));
  const archived = await archivedWorkerAssets(root);
  const superseded = await readSuperseded(root);
  for (const name of current) delete superseded[name];
  for (const name of archived) {
    if (!current.has(name)) superseded[name] ??= today;
  }
  const latest = Object.values(superseded).sort().at(-1);
  const dropped = archived.filter(
    (name) => superseded[name] && isOutdated(superseded[name], latest),
  );
  for (const name of dropped) {
    await rm(resolve(root, "deployment/worker-assets", `${name}.gz`));
    await rm(resolve(root, "public/workers", name), { force: true });
  }
  const entries = Object.entries(superseded).sort(
    ([a, from], [b, to]) => from.localeCompare(to) || a.localeCompare(b),
  );
  await writeFile(
    supersededPath(root),
    `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`,
  );
  return dropped;
}

/**
 * What a change does to the archive that it must not do. `base` and `head` map
 * archived file names to a hash of the file, `current` names what a fresh build
 * of this change produced.
 */
export function archiveViolations({
  base,
  baseSuperseded,
  head,
  headSuperseded,
  current,
  now,
}) {
  const violations = [];
  for (const [name, hash] of Object.entries(base)) {
    // A base from before the list existed is judged by the new one.
    const date = baseSuperseded ? baseSuperseded[name] : headSuperseded[name];
    if (head[name] === undefined) {
      if (!date || !isOutdated(date, now)) {
        violations.push(
          `${name} was removed, but open tabs may still ask for it`,
        );
      }
    } else if (head[name] !== hash) {
      violations.push(`${name} changed; archived files never do`);
    }
  }
  for (const [name, date] of Object.entries(baseSuperseded ?? {})) {
    if (current.includes(name)) continue;
    if (!(headSuperseded[name] >= date)) {
      violations.push(`the date of ${name} is earlier than ${date} or gone`);
    }
  }
  for (const [name, date] of Object.entries(headSuperseded)) {
    if (!baseSuperseded || baseSuperseded[name]) continue;
    if (base[name] === undefined) {
      violations.push(`${name} has a date, but was never released`);
    } else if (isOlder(date, RELEASE_DAYS, now)) {
      violations.push(
        `${name} is replaced now, not on ${date}; correct its date`,
      );
    }
  }
  for (const name of Object.keys(head)) {
    if (base[name] === undefined && !current.includes(name)) {
      violations.push(
        `${name} is new, but a build of this commit does not produce it`,
      );
    }
    if (!current.includes(name) && !headSuperseded[name]) {
      violations.push(`${name} has no date in superseded.json`);
    }
  }
  return violations;
}
