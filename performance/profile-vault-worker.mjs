// Compares emitted vault workers in real browsers, interleaved in one page.
//   node performance/profile-vault-worker.mjs before=<worker.js> after=<worker.js>
// Options: --browsers=chromium,webkit,firefox --sizes=50,1000 --rounds=7
//   --<label>-concurrency=4, the metadata concurrency that client asked for
// Loopback only: it measures the worker, not the network.
// PLAYWRIGHT_CORE names another playwright-core directory when the installed
// browsers belong to a different Playwright version.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const { default: playwright } = await import(
  process.env.PLAYWRIGHT_CORE
    ? pathToFileURL(resolve(process.env.PLAYWRIGHT_CORE, "index.js")).href
    : "playwright-core"
);

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const option = (name, fallback) =>
  args
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.slice(name.length + 3)
    .split(",") ?? fallback;
const variants = new Map();
const concurrency = {};
for (const arg of args.filter((value) => !value.startsWith("--"))) {
  const [label, path] = arg.split("=");
  variants.set(label, await readFile(resolve(path)));
  concurrency[label] = Number(option(`${label}-concurrency`, ["4"])[0]);
}
if (!variants.size) throw new Error("Name at least one worker: label=<path>.");
const browsers = option("browsers", ["chromium", "webkit", "firefox"]);
const sizes = option("sizes", ["50", "1000"]).map(Number);
const rounds = Number(option("rounds", ["7"])[0]);

const page = await build({
  entryPoints: [
    resolve(root, "scripts/test-fixtures/vault-worker-profile-page.ts"),
  ],
  bundle: true,
  platform: "browser",
  format: "esm",
  tsconfig: resolve(root, "tsconfig.json"),
  write: false,
});
const server = createServer((request, response) => {
  const name = request.url.slice(1);
  if (name === "entry.js" || variants.has(name)) {
    response.writeHead(200, {
      "Content-Type": "text/javascript",
      "Cache-Control": "public, max-age=31536000, immutable",
    });
    response.end(variants.get(name) ?? page.outputFiles[0].contents);
    return;
  }
  response.writeHead(name ? 404 : 200, {
    "Content-Type": "text/html",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'",
  });
  response.end(
    '<!doctype html><title>Vault worker profile</title><script type="module" src="/entry.js"></script>',
  );
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

try {
  for (const name of browsers) {
    const browser = await playwright[name].launch().catch((error) => {
      console.error(`${name} did not start: ${error.message.split("\n")[0]}`);
    });
    if (!browser) continue;
    try {
      const tab = await browser.newPage();
      await tab.goto(`http://127.0.0.1:${server.address().port}/`);
      await tab.waitForFunction(() => window.profileVaultWorkers);
      const results = await tab.evaluate(
        (input) => window.profileVaultWorkers(input),
        { variants: [...variants.keys()], concurrency, sizes, rounds },
      );
      for (const row of results)
        console.log(JSON.stringify({ browser: name, ...row }));
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
}
