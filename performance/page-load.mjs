// Browser page-load gate: drives headless Chromium through a production build
// and fails when a page, a navigation or a preview gets slower (or heavier)
// than its budget in performance/page-load-budgets.json.
//
// Every request goes through a proxy that adds production-like latency (see
// latency-proxy.mjs), so a change that adds a round trip shows up as time.
//
// How the budgets were set (December 2026, from CI medians): navigation that
// renders from memory takes 7-42 ms, and anything that waits on the server
// takes at least one 90 ms round trip, so navigation budgets sit just under
// that. Before PR #95 the same clicks took 187-799 ms. Byte budgets are about
// 10% over the measured transfer. Raise a budget only with the reason in the
// commit; a slower median usually means a click now waits on the network.
//
// Needs an isolated deployment: it creates its own account directly in the
// database (like mixed-fixture.mjs) and uploads a small folder to it.
//
//   AERALYTH_PERF_ISOLATED=1 AERALYTH_PAGE_LOAD_URL=http://127.0.0.1:18081 \
//     node performance/page-load.mjs

import { randomBytes } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright-core";

import { isolatedOrigin } from "./arrival-load.mjs";
import { startLatencyProxy } from "./latency-proxy.mjs";
import { quote, sqlClient } from "./mixed-fixture.mjs";
import {
  evaluateBudgets,
  format,
  markdownSummary,
  readBudgetFile,
  summarize,
} from "./page-load-budget.mjs";

const env = process.env;
const target = new URL(
  isolatedOrigin(env.AERALYTH_PAGE_LOAD_URL ?? "http://127.0.0.1:8080"),
);
const budgetFile = await readBudgetFile(
  env.AERALYTH_PAGE_LOAD_BUDGETS ??
    fileURLToPath(new URL("./page-load-budgets.json", import.meta.url)),
);
const runs = Number(env.AERALYTH_PAGE_LOAD_RUNS ?? budgetFile.runs);
const enforce = env.AERALYTH_PAGE_LOAD_ENFORCE !== "0";
const outputPath = env.AERALYTH_PAGE_LOAD_OUTPUT;
/**
 * How long the pointer rests on a link before the click. Well past the 50 ms
 * intent delay in src/components/intent-link.tsx, so the prefetch has started
 * before the wait for quiet begins (the method behind PR #95's numbers).
 */
const HOVER_DWELL_MS = 500;
/** Requests must stay finished this long before the pointer counts as rested. */
const QUIET_MS = 150;
const STEP_TIMEOUT_MS = 60_000;
/** Vault setup derives a key with Argon2id (256 MiB) on a shared runner. */
const SETUP_TIMEOUT_MS = 180_000;
const FOLDER_NAME = "page-load";

const network = budgetFile.network;
const proxy = await startLatencyProxy({
  target: { host: target.hostname, port: Number(target.port || 80) },
  ...network,
});
const origin = `http://127.0.0.1:${proxy.port}`;

const samples = {};
const record = (name, value) => {
  samples[name] ??= [];
  samples[name].push(value);
  const unit = budgetFile.budgets[name]?.unit ?? "ms";
  console.log(`${name}: ${format(value, unit)}`);
};

const sql = sqlClient(env, STEP_TIMEOUT_MS);
const suffix = randomBytes(6).toString("hex");
const username = `pageload${suffix}`;
const password = randomBytes(18).toString("base64url");
const fixtureDirectory = await mkdtemp(path.join(tmpdir(), "aeralyth-pl-"));

// A user without a vault, as an invitation leaves one. Auto-lock "never"
// keeps the resume marker in localStorage, so a reload resumes the vault the
// way a returning visitor's tab does instead of asking for the password.
await sql(`INSERT INTO users (id, username, password_hash, role,
  vault_auto_lock_minutes, folder_zip_prompt_enabled)
  VALUES (${quote(`usr_${username}`)}, ${quote(username)},
  crypt(${quote(password)}, gen_salt('bf')), 'user', 0, FALSE);`);

// page-load/folder-1/note-1.txt … one folder per measured navigation, so no
// run is served from a page or a preview an earlier run already cached.
const root = path.join(fixtureDirectory, FOLDER_NAME);
for (let index = 1; index <= runs; index++) {
  await mkdir(path.join(root, `folder-${index}`), { recursive: true });
  await writeFile(
    path.join(root, `folder-${index}`, `note-${index}.txt`),
    `Aeralyth page-load fixture ${index}\n`,
  );
}

// Opt in so the short CI gate keeps its historical fixture and budgets.
const checkDownloads = env.AERALYTH_PAGE_LOAD_DOWNLOADS === "1";
const dense = env.AERALYTH_PAGE_LOAD_DENSE === "1" || checkDownloads;
if (dense) {
  const deep = path.join(root, "level-2", "level-3", "level-4", "level-5");
  await mkdir(deep, { recursive: true });
  await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      writeFile(path.join(deep, `dense-${i}.txt`), "x".repeat(8192)),
    ),
  );
  for (let i = 0; i < 10; i++) {
    const folder = path.join(root, `sweep-${i}`);
    await mkdir(folder);
    await writeFile(path.join(folder, "sample.txt"), "fixture");
  }
}

const browser = await chromium.launch({ headless: true });
/** The page a step is driving, kept for diagnostics when a step fails. */
let currentPage = null;
let failure;
try {
  await setUpVault();
  for (let run = 0; run < runs; run++) await measureColdSignIn(run === 0);
  console.log(`Measured ${runs} runs of each step through ${origin}.`);
} catch (error) {
  failure = error;
} finally {
  await browser.close();
  await proxy.close();
  await rm(fixtureDirectory, { recursive: true, force: true });
}
if (failure) throw failure;

const measured = Object.fromEntries(
  Object.entries(samples).map(([name, values]) => [name, summarize(values)]),
);
// Extra dense samples are exploratory and reported separately until CI
// has enough measurements to establish a stable budget.
const {
  "dense-folder-navigation": denseFolder,
  "breadcrumb-navigation": breadcrumb,
  ...gated
} = measured;
if (dense) console.log("Dense folder medians", { denseFolder, breadcrumb });
const result = evaluateBudgets(gated, budgetFile.budgets);
const summary = markdownSummary(result, network);
console.log(summary);
if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, summary);
if (outputPath) {
  await writeFile(
    outputPath,
    `${JSON.stringify({ network, runs, measured, violations: result.violations }, null, 2)}\n`,
  );
}
if (result.violations.length && enforce) {
  console.error("Page-load budgets exceeded:");
  for (const violation of result.violations) console.error(`- ${violation}`);
  process.exitCode = 1;
}

// ---------------------------------------------------------------------------

/** Logs what the page showed when a step failed and keeps a screenshot. */
async function describeFailure(page) {
  if (!page || page.isClosed()) return;
  console.error(`Failed on ${page.url()}`);
  const visible = await page.evaluate(() => {
    const dialog = document.querySelector("[role=dialog]");
    const text = (dialog ?? document.querySelector("main") ?? document.body)
      .innerText;
    return `${dialog ? "Open dialog" : "Page"}: ${text.slice(0, 2000)}`;
  });
  console.error(visible);
  if (outputPath) {
    const screenshot = path.join(
      path.dirname(outputPath),
      "page-load-failure.png",
    );
    await page.screenshot({ path: screenshot, fullPage: true });
    console.error(`Screenshot: ${screenshot}`);
  }
}

/**
 * Tracks requests the page makes to the app, apart from the long-lived
 * realtime stream, so a step can wait for prefetches to finish and count what
 * a click still had to fetch.
 */
function trackRequests(context) {
  const inFlight = new Set();
  const started = [];
  const counted = (request) => {
    const url = new URL(request.url());
    return url.origin === origin && url.pathname !== "/api/events";
  };
  context.on("request", (request) => {
    if (!counted(request)) return;
    inFlight.add(request);
    started.push({
      at: performance.now(),
      url: request.url(),
      document: request.resourceType() === "document",
    });
  });
  for (const event of ["requestfinished", "requestfailed"]) {
    context.on(event, (request) => inFlight.delete(request));
  }
  return {
    /** Resolves once no request has been in flight for `QUIET_MS`. */
    async quiet(page, timeoutMs = 10_000) {
      const deadline = performance.now() + timeoutMs;
      let quietSince = performance.now();
      while (performance.now() < deadline) {
        if (inFlight.size) quietSince = performance.now();
        else if (performance.now() - quietSince >= QUIET_MS) return;
        await page.waitForTimeout(25);
      }
      throw new Error(
        `Requests still in flight after ${timeoutMs} ms: ${[...inFlight].map((request) => request.url()).join(", ")}`,
      );
    },
    since(at) {
      return started.filter((entry) => entry.at >= at);
    },
    documentsSince(at) {
      return started.filter((entry) => entry.at >= at && entry.document);
    },
  };
}

async function newContext() {
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1440, height: 900 },
    // CI's MinIO bucket speaks plain HTTP, and a production build's CSP only
    // admits an HTTPS bucket origin (src/lib/storage-origin.ts), so previews
    // could not reach it. Production's bucket is HTTPS; nothing timed here
    // depends on the policy.
    bypassCSP: true,
  });
  context.requests = trackRequests(context);
  if (checkDownloads) {
    // Exercise the transferable service-worker stream in headless Chromium.
    await context.addInitScript(() => {
      Object.defineProperty(window, "showSaveFilePicker", { value: undefined });
    });
  }
  // Every document records when the last click happened, on the page clock
  // and as an absolute time that survives a full page load in this tab.
  await context.addInitScript(() => {
    document.addEventListener(
      "click",
      (event) => {
        window.__pageLoadClickAt = event.timeStamp;
        sessionStorage.setItem(
          "page-load-click-at",
          String(performance.timeOrigin + event.timeStamp),
        );
      },
      { capture: true },
    );
  });
  context.setDefaultTimeout(STEP_TIMEOUT_MS);
  return context;
}

/** Sums the encoded bytes of built assets fetched while `phase` is current. */
function trackAssetBytes(context) {
  const totals = {};
  const pending = [];
  let phase = null;
  context.on("requestfinished", (request) => {
    const current = phase;
    if (!current) return;
    const url = new URL(request.url());
    if (url.origin !== origin) return;
    const asset =
      url.pathname.startsWith("/_next/static/") ||
      url.pathname.startsWith("/workers/") ||
      url.pathname.endsWith(".wasm");
    if (!asset) return;
    pending.push(
      request.sizes().then(
        (sizes) => {
          totals[current] = (totals[current] ?? 0) + sizes.responseBodySize;
        },
        () => {},
      ),
    );
  });
  return {
    start(name) {
      phase = name;
      totals[name] = 0;
    },
    async stop() {
      phase = null;
      await Promise.all(pending.splice(0));
      return totals;
    },
  };
}

async function signIn(page) {
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/**
 * The fixture's password hash was written by SQL, as a seeded or bootstrap
 * account's is. The form refuses it once and then offers to upgrade it.
 */
async function signInWithOlderAccount(page) {
  await signIn(page);
  await page
    .getByRole("button", { name: "Sign in with an older account" })
    .click();
  await page
    .getByRole("dialog", { name: "Sign in with an older account?" })
    .getByRole("button", { name: "Send password and sign in" })
    .click();
}

/** First sign-in creates the vault; then the fixture folder is uploaded. */
async function setUpVault() {
  const context = await newContext();
  try {
    const page = await context.newPage();
    currentPage = page;
    await page.goto("/login");
    await signInWithOlderAccount(page);
    const dialog = page.getByRole("dialog", {
      name: "Store your recovery key",
    });
    await dialog.waitFor({ timeout: SETUP_TIMEOUT_MS });
    await dialog.getByRole("checkbox").check();
    await dialog.getByRole("button", { name: "Continue" }).click();
    await page.waitForURL("**/files");
    await page.getByRole("main").getByText("No files or folders yet").waitFor();
    // React may show the page while its streamed copy is still in the document,
    // hidden, for up to 300 ms. Until then every label exists twice.
    await page.waitForFunction(
      () => !document.querySelector('div[hidden][id^="S:"]'),
    );
    await page.getByLabel("Choose a folder to upload").setInputFiles(root);
    await page
      .getByRole("link", { name: FOLDER_NAME, exact: true })
      .waitFor({ timeout: SETUP_TIMEOUT_MS });
    await checkNewItems(page);
  } catch (error) {
    await describeFailure(currentPage).catch((diagnostic) =>
      console.error(`No failure diagnostics: ${diagnostic.message}`),
    );
    throw error;
  } finally {
    await context.close();
  }
}

/**
 * The New menu end to end: a folder and a text file made in the browser land
 * encrypted in the listing, a taken name is refused, and the file previews.
 */
async function checkNewItems(page) {
  const openNew = async (item, title) => {
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: item }).click();
    return page.getByRole("dialog", { name: title });
  };

  let dialog = await openNew("New folder", "New folder");
  await dialog.getByLabel("Name").fill("Made here");
  await dialog.getByRole("button", { name: "Create" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByRole("link", { name: "Made here", exact: true }).waitFor();

  dialog = await openNew("New folder", "New folder");
  await dialog.getByLabel("Name").fill("made HERE");
  await dialog.getByRole("button", { name: "Create" }).click();
  await dialog.getByRole("alert").getByText("is already here").waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });

  const text = "# Written in the browser\n\nEncrypted before upload.";
  dialog = await openNew("New text file", "New text file");
  await dialog.getByLabel("Name").fill("hello.md");
  await dialog.getByLabel("Contents").fill(text);
  await dialog.getByRole("button", { name: "Create" }).click();
  await dialog.waitFor({ state: "hidden" });
  const preview = page.getByRole("button", { name: "Preview hello.md" });
  await preview.waitFor({ timeout: SETUP_TIMEOUT_MS });
  await preview.click();
  await page
    .getByRole("dialog", { name: "hello.md" })
    .locator("pre")
    .getByText("Written in the browser")
    .waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  console.log("New folder and New text file work end to end.");
}

/**
 * Resolves once the current listing is on screen with every name decrypted,
 * returning the page clock at that frame. A page streamed behind its loading
 * shell arrives in a hidden container that React keeps for up to 300 ms after
 * it has rendered the listing itself; those copies of the rows never show.
 */
function listingReady(page, { pathname = "/files", expect }) {
  return page
    .waitForFunction(
      ({ pathname, expect }) => {
        if (location.pathname !== pathname) return false;
        const rows = [
          ...document.querySelectorAll("[data-metadata-status]"),
        ].filter((row) => !row.closest("[hidden]"));
        if (!rows.length) return false;
        if (rows.some((row) => row.dataset.metadataStatus !== "ready"))
          return false;
        if (expect && !document.querySelector(`[aria-label="${expect}"]`)) {
          const links = [...document.querySelectorAll("a")];
          if (!links.some((link) => link.textContent?.trim() === expect))
            return false;
        }
        return performance.now();
      },
      { pathname, expect },
      { polling: "raf", timeout: STEP_TIMEOUT_MS },
    )
    .then((handle) => handle.jsonValue());
}

/**
 * Rests the pointer on `locator` until whatever that intent fetches has
 * arrived, clicks, and returns the time from click to `ready` along with the
 * requests the click still had to make. This is the path PR #95 made render
 * from memory: 0 requests and well under one round trip.
 */
async function timedClick(page, locator, ready) {
  const requests = page.context().requests;
  // A link that appears under a still pointer gets no pointerenter, so start
  // every rest from outside it, as a hand moving to the link does.
  await page.mouse.move(1, 1);
  const hoveredAt = performance.now();
  await locator.hover();
  await page.waitForTimeout(HOVER_DWELL_MS);
  await requests.quiet(page);
  const clickedAt = performance.now();
  const prefetched = requests.since(hoveredAt);
  if (prefetched.length)
    console.log(
      `  requests while resting: ${prefetched.map((entry) => entry.url).join(", ")}`,
    );
  const destination = await locator.getAttribute("href");
  await locator.click();
  const readyAt = await ready();
  const clickAt = await page.evaluate(() => window.__pageLoadClickAt);
  const made = requests.since(clickedAt);
  if (made.length)
    console.log(
      `  requests after click: ${made.map((entry) => entry.url).join(", ")}`,
    );
  // Only requests for the page being opened count: its page payload or its
  // folder listing. Background work a click also starts (another link's
  // loading shell, settings data) does not hold the page back.
  const forDestination = destination
    ? made.filter((entry) => isRequestFor(entry.url, destination))
    : made;
  return { ms: readyAt - clickAt, requests: forDestination.length };
}

/** Whether `url` fetches the page at `href` or that page's folder listing. */
function isRequestFor(url, href) {
  const request = new URL(url, origin);
  const target = new URL(href, origin);
  const folder = (value) => value.searchParams.get("folder");
  if (request.pathname === "/api/files")
    return folder(request) !== null && folder(request) === folder(target);
  return (
    request.pathname === target.pathname && folder(request) === folder(target)
  );
}

/** Records a timed click as `<name>` and `<name>-requests`. */
function recordClick(name, { ms, requests }) {
  record(name, ms);
  if (budgetFile.budgets[`${name}-requests`])
    record(`${name}-requests`, requests);
}

async function measureColdSignIn(firstRun) {
  // A new context has an empty HTTP cache, like a first visit.
  const context = await newContext();
  const assets = trackAssetBytes(context);
  try {
    const page = await context.newPage();
    currentPage = page;
    assets.start("login");
    await page.goto("/login", { waitUntil: "load" });
    const paint = await page
      .waitForFunction(
        () => {
          const [navigation] = performance.getEntriesByType("navigation");
          const [fcp] = performance.getEntriesByName("first-contentful-paint");
          return navigation && fcp
            ? { firstByte: navigation.responseStart, fcp: fcp.startTime }
            : false;
        },
        undefined,
        { timeout: STEP_TIMEOUT_MS },
      )
      .then((handle) => handle.jsonValue());
    record("login-first-byte", paint.firstByte);
    record("login-first-contentful-paint", paint.fcp);
    // The form boots the vault worker on mount; count it with the page.
    await page.waitForLoadState("networkidle");

    assets.start("dashboard");
    await signIn(page);
    await page.waitForURL("**/files", { timeout: SETUP_TIMEOUT_MS });
    const signInMs = await page
      .waitForFunction(
        (expect) => {
          const rows = [
            ...document.querySelectorAll("[data-metadata-status]"),
          ].filter((row) => !row.closest("[hidden]"));
          if (!rows.length) return false;
          if (rows.some((row) => row.dataset.metadataStatus !== "ready"))
            return false;
          const links = [...document.querySelectorAll("a")];
          if (!links.some((link) => link.textContent?.trim() === expect))
            return false;
          const clickAt = Number(sessionStorage.getItem("page-load-click-at"));
          return performance.timeOrigin + performance.now() - clickAt;
        },
        FOLDER_NAME,
        { polling: "raf", timeout: SETUP_TIMEOUT_MS },
      )
      .then((handle) => handle.jsonValue());
    record("sign-in-to-files", signInMs);
    const bytes = await assets.stop();
    record("login-transfer-bytes", bytes.login);
    record("dashboard-transfer-bytes", bytes.dashboard);

    // Reload with a warm cache: the early-start script resumes the vault. Not
    // before the sidebar's prefetches are done: they hold the browser's few
    // HTTP/1.1 connections and the document would queue behind them.
    await context.requests.quiet(page);
    await page.reload({ waitUntil: "commit" });
    record("files-reload", await listingReady(page, { expect: FOLDER_NAME }));

    // The bare domain renders the files view itself; a redirect to /files
    // would cost every visit that starts there a second document request.
    const homeAt = performance.now();
    await page.goto("/", { waitUntil: "commit" });
    await listingReady(page, { pathname: "/", expect: FOLDER_NAME });
    record(
      "home-document-requests",
      context.requests.documentsSince(homeAt).length,
    );
    await page.goto("/files", { waitUntil: "commit" });
    await listingReady(page, { expect: FOLDER_NAME });

    // The in-session steps need one sample per run, not one per context.
    if (firstRun) await measureInSession(page);
    if (dense) await measureDenseFolder(page);
  } catch (error) {
    await describeFailure(currentPage).catch((diagnostic) =>
      console.error(`No failure diagnostics: ${diagnostic.message}`),
    );
    throw error;
  } finally {
    await context.close();
  }
}

async function measureInSession(page) {
  const mainNavigation = page.getByRole("navigation", {
    name: "Main navigation",
  });
  const folderLink = (name) => page.getByRole("link", { name, exact: true });

  await folderLink(FOLDER_NAME).click();
  await listingReady(page, { expect: "folder-1" });

  for (let index = 1; index <= runs; index++) {
    const folder = `folder-${index}`;
    const note = `note-${index}.txt`;
    recordClick(
      "folder-navigation",
      await timedClick(page, folderLink(folder), () =>
        listingReady(page, { expect: `Preview ${note}` }),
      ),
    );
    const marker = `Aeralyth page-load fixture ${index}`;
    recordClick(
      "preview-open",
      await timedClick(
        page,
        page.getByRole("button", { name: `Preview ${note}` }),
        () =>
          page
            .waitForFunction(
              (marker) =>
                [...document.querySelectorAll("[role=dialog] pre")].some(
                  (pre) => pre.textContent?.includes(marker),
                ) && performance.now(),
              marker,
              { polling: "raf", timeout: STEP_TIMEOUT_MS },
            )
            .then((handle) => handle.jsonValue()),
      ),
    );
    if (checkDownloads && index === 1) {
      let objects = 0;
      const countObject = (request) => {
        if (new URL(request.url()).searchParams.has("X-Amz-Signature"))
          objects++;
      };
      page.on("request", countObject);
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: STEP_TIMEOUT_MS }),
        page
          .getByRole("button", { name: `Download ${note}`, exact: true })
          .click(),
      ]);
      const path = await download.path();
      page.off("request", countObject);
      if (!path || !(await readFile(path, "utf8")).includes(marker))
        throw new Error("Incorrect preview download.");
      if (objects) throw new Error("A verified preview was downloaded twice.");
      console.log("Preview download verified with no additional storage GET.");
    }
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.context().requests.quiet(page);

    // Back to the folder just left: the router keeps it, so no request.
    const backAt = performance.now();
    const startedAt = await page.evaluate(() => {
      const at = performance.now();
      history.back();
      return at;
    });
    const readyAt = await listingReady(page, {
      pathname: "/files",
      expect: folder,
    });
    recordClick("folder-back", {
      ms: readyAt - startedAt,
      requests: page.context().requests.since(backAt).length,
    });

    // Into the same folder again, with no hover first: the visited page is
    // kept for a minute, so this renders from memory too.
    await page.context().requests.quiet(page);
    const revisitAt = performance.now();
    const revisitStartedAt = await folderLink(folder).evaluate((link) => {
      const at = performance.now();
      link.click();
      return at;
    });
    recordClick("folder-revisit", {
      ms:
        (await listingReady(page, { expect: `Preview ${note}` })) -
        revisitStartedAt,
      requests: page.context().requests.since(revisitAt).length,
    });
    await page.goBack();
    await listingReady(page, { expect: folder });
  }

  const sections = [
    { link: "Trash", pathname: "/trash", text: "Trash is empty." },
    { link: "Settings", pathname: "/settings", heading: "Profile" },
    { link: "Favorites", pathname: "/favorites", text: "No favorite files." },
    { link: "Shared", pathname: "/shared", text: "No shared files." },
    { link: "Files", pathname: "/files", listing: FOLDER_NAME },
  ];
  for (let index = 0; index < runs; index++) {
    const section = sections[index % sections.length];
    const ready = section.listing
      ? () => listingReady(page, { expect: section.listing })
      : () =>
          page
            .waitForFunction(
              ({ pathname, text, heading }) => {
                if (location.pathname !== pathname) return false;
                if (heading) {
                  const headings = [...document.querySelectorAll("h2")];
                  if (!headings.some((h) => h.textContent?.trim() === heading))
                    return false;
                } else if (!document.body.innerText.includes(text)) {
                  return false;
                }
                return performance.now();
              },
              section,
              { polling: "raf", timeout: STEP_TIMEOUT_MS },
            )
            .then((handle) => handle.jsonValue());
    recordClick(
      "section-navigation",
      await timedClick(
        page,
        mainNavigation.getByRole("link", { name: section.link, exact: true }),
        ready,
      ),
    );
  }
}

// No hover dwell before these clicks. Measure the frame where all 50 names
// have decrypted, including the effect of canceling the previous listing.
async function measureDenseFolder(page) {
  const requests = page.context().requests;
  const link = (name) => page.getByRole("link", { name, exact: true });
  await page.goto("/files", { waitUntil: "commit" });
  await listingReady(page, { expect: FOLDER_NAME });
  await link(FOLDER_NAME).evaluate((a) => a.click());
  await listingReady(page, { expect: "sweep-9" });
  await requests.quiet(page);
  const sweepAt = performance.now();
  await page.getByRole("link", { name: /^sweep-\d$/u }).evaluateAll((links) => {
    if (links.length !== 10) throw new Error("Missing sweep targets");
    for (const target of links) {
      for (const type of ["pointerover", "pointerout"])
        target.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerType: "mouse",
            relatedTarget: null,
          }),
        );
    }
  });
  await requests.quiet(page);
  const listings = (at) =>
    requests
      .since(at)
      .filter(({ url }) =>
        ["/api/files", "/files"].includes(new URL(url).pathname),
      ).length;
  console.log(
    `Ten-folder pointer sweep requested ${listings(sweepAt)} listings`,
  );
  for (const depth of [2, 3, 4]) {
    await link(`level-${depth}`).evaluate((a) => a.click());
    await listingReady(page, { expect: `level-${depth + 1}` });
  }
  const started = await link("level-5").evaluate((a) => {
    const now = performance.now();
    a.click();
    return now;
  });
  const ready = await listingReady(page, { expect: "Preview dense-49.txt" });
  if ((await page.locator('[data-metadata-status="ready"]').count()) !== 50)
    throw new Error("Expected 50 decrypted rows");
  record("dense-folder-navigation", ready - started);
  await requests.quiet(page);
  const backAt = performance.now();
  const clickAt = await link("level-4").evaluate((a) => {
    const now = performance.now();
    a.click();
    return now;
  });
  record(
    "breadcrumb-navigation",
    (await listingReady(page, { expect: "level-5" })) - clickAt,
  );
  console.log(`Breadcrumb requested ${listings(backAt)} listings`);
  if (checkDownloads) {
    await page
      .getByRole("button", { name: "Actions for level-5", exact: true })
      .click();
    const start = performance.now();
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: STEP_TIMEOUT_MS }),
      page.getByRole("menuitem", { name: "Download ZIP", exact: true }).click(),
    ]);
    const firstByte = performance.now() - start;
    const path = await download.path();
    if (!path) throw new Error("ZIP download failed");
    const elapsed = performance.now() - start;
    const { ZipReader, BlobReader, TextWriter } = await import(
      "@zip.js/zip.js"
    );
    const archive = new ZipReader(
      new BlobReader(new Blob([await readFile(path)])),
      { useWebWorkers: false },
    );
    try {
      const files = (await archive.getEntries()).filter(
        (entry) => !entry.directory,
      );
      if (files.length !== 50) throw new Error("Incomplete ZIP.");
      for (const file of files) {
        const text = await file.getData(new TextWriter(), {
          checkSignature: true,
        });
        if (text !== "x".repeat(8192))
          throw new Error("Wrong ZIP entry content.");
      }
      console.log(
        `50 verified ZIP files, download event at ${Math.round(firstByte)} ms, completed in ${Math.round(elapsed)} ms`,
      );
    } finally {
      await archive.close();
    }
  }
}
