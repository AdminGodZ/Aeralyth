import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

// Scripts, styles and workers are named by their content, so each can be
// compressed once at build time with settings far too slow for a live
// response. Caddy then sends the smallest copy a browser accepts straight
// from disk (`precompressed br gzip`) instead of compressing per request.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const directories = [".next/static", "public/workers"];
const compressible = /\.(?:css|js|wasm)$/u;
// Below this a response fits in one packet either way.
const MINIMUM_BYTES = 1024;

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

async function* walk(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile() && compressible.test(entry.name)) yield path;
  }
}

async function precompress(path) {
  if ((await stat(path)).size < MINIMUM_BYTES) return null;
  const bytes = await readFile(path);
  const [br, gz] = await Promise.all([
    brotli(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    }),
    gzipped(bytes, { level: 9 }),
  ]);
  // A copy that is not smaller would only cost the browser a decode.
  if (br.length < bytes.length) await writeFile(`${path}.br`, br);
  if (gz.length < bytes.length) await writeFile(`${path}.gz`, gz);
  return { raw: bytes.length, br: br.length, gz: gz.length };
}

const totals = { files: 0, raw: 0, br: 0, gz: 0 };
for (const directory of directories) {
  const paths = [];
  for await (const path of walk(resolve(root, directory))) paths.push(path);
  // zlib runs on the libuv pool; a handful at a time keeps memory flat.
  for (let index = 0; index < paths.length; index += 8) {
    const sizes = await Promise.all(
      paths.slice(index, index + 8).map(precompress),
    );
    for (const size of sizes) {
      if (!size) continue;
      totals.files += 1;
      totals.raw += size.raw;
      totals.br += size.br;
      totals.gz += size.gz;
    }
  }
}

if (totals.files === 0) {
  throw new Error(
    "No built assets to compress. Run the production build first.",
  );
}
const kilobytes = (bytes) => `${(bytes / 1024).toFixed(0)} kB`;
console.log(
  `Compressed ${totals.files} assets: ${kilobytes(totals.raw)} raw, ${kilobytes(totals.gz)} gzip, ${kilobytes(totals.br)} brotli.`,
);
