import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  evaluateBudgets,
  format,
  markdownSummary,
  parseBudgets,
  readBudgetFile,
  summarize,
} from "./page-load-budget.mjs";

const budgets = {
  "files-reload": { unit: "ms", max: 800, description: "reload" },
  "login-script-bytes": { unit: "bytes", max: 2048, description: "js" },
};

test("the checked-in budget file is valid", async () => {
  const file = await readBudgetFile(
    fileURLToPath(new URL("./page-load-budgets.json", import.meta.url)),
  );
  assert.ok(Object.keys(file.budgets).length > 0);
});

test("summaries use the median so one slow run does not fail the gate", () => {
  assert.deepEqual(summarize([300, 100, 5_000]), {
    runs: 3,
    median: 300,
    min: 100,
    max: 5_000,
    samples: [300, 100, 5_000],
  });
  assert.equal(summarize([1, 2, 3, 10]).median, 2.5);
  assert.throws(() => summarize([]), /No samples/);
  assert.throws(() => summarize([Number.NaN]), /Invalid sample/);
});

test("a median at its budget passes and one over it fails", () => {
  const passing = evaluateBudgets(
    {
      "files-reload": summarize([800, 790, 5_000]),
      "login-script-bytes": summarize([2048]),
    },
    budgets,
  );
  assert.deepEqual(passing.violations, []);

  const failing = evaluateBudgets(
    {
      "files-reload": summarize([801, 900, 950]),
      "login-script-bytes": summarize([4096]),
    },
    budgets,
  );
  assert.equal(failing.violations.length, 2);
  assert.match(failing.violations[0], /files-reload: median 900 ms is over/);
  assert.match(failing.violations[1], /4\.0 KiB is over the 2\.0 KiB budget/);
});

test("a zero-request budget passes only when no request was made", () => {
  const budget = {
    "folder-navigation-requests": {
      unit: "requests",
      max: 0,
      description: "requests after the click",
    },
  };
  assert.deepEqual(
    evaluateBudgets(
      { "folder-navigation-requests": summarize([0, 0, 1]) },
      budget,
    ).violations,
    [],
  );
  assert.match(
    evaluateBudgets(
      { "folder-navigation-requests": summarize([1, 1, 0]) },
      budget,
    ).violations[0],
    /median 1 request is over the 0 requests budget/,
  );
});

test("a budget that was never measured, or a metric without one, fails", () => {
  const { violations } = evaluateBudgets(
    {
      "files-reload": summarize([10]),
      "new-metric": summarize([10]),
    },
    budgets,
  );
  assert.deepEqual(violations, [
    "login-script-bytes: not measured",
    "new-metric: measured without a budget",
  ]);
});

test("budget files are validated before a browser starts", () => {
  const network = {
    latencyMs: 45,
    downloadBytesPerSecond: 1,
    uploadBytesPerSecond: 1,
  };
  assert.doesNotThrow(() => parseBudgets({ runs: 3, network, budgets }));
  assert.throws(() => parseBudgets({ runs: 0, network, budgets }), /runs/);
  assert.throws(
    () => parseBudgets({ runs: 3, network: {}, budgets }),
    /network\.latencyMs/,
  );
  assert.throws(
    () =>
      parseBudgets({
        runs: 3,
        network,
        budgets: { x: { unit: "s", max: 1, description: "x" } },
      }),
    /unit/,
  );
  assert.throws(
    () =>
      parseBudgets({
        runs: 3,
        network,
        budgets: { x: { unit: "ms", max: -1, description: "x" } },
      }),
    /max/,
  );
});

test("the job summary is a readable table", () => {
  const result = evaluateBudgets(
    { "files-reload": summarize([900]) },
    { "files-reload": budgets["files-reload"] },
  );
  const markdown = markdownSummary(result, {
    latencyMs: 45,
    downloadBytesPerSecond: 6_250_000,
  });
  assert.match(markdown, /45 ms added per request, 50 Mbit\/s down/);
  assert.match(
    markdown,
    /\| files-reload \| 900 ms \| 900 ms \| 900 ms \| 800 ms \| Fail \|/,
  );
  assert.equal(format(512, "bytes"), "512 B");
  assert.equal(format(1536, "bytes"), "1.5 KiB");
  assert.equal(format(0, "requests"), "0 requests");
  assert.equal(format(1, "requests"), "1 request");
});

test("the latency proxy adds a round trip per request and keeps bytes in order", async () => {
  const { createServer } = await import("node:http");
  const { startLatencyProxy } = await import("./latency-proxy.mjs");
  const body = Buffer.alloc(200_000, 7);
  const server = createServer((_request, response) => {
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const proxy = await startLatencyProxy({
    target: { host: "127.0.0.1", port: server.address().port },
    latencyMs: 60,
    downloadBytesPerSecond: 1_000_000,
    uploadBytesPerSecond: 1_000_000,
  });
  try {
    const started = performance.now();
    const response = await fetch(`http://127.0.0.1:${proxy.port}/`);
    const received = Buffer.from(await response.arrayBuffer());
    const elapsed = performance.now() - started;
    assert.ok(received.equals(body), "bytes changed in transit");
    // The request costs a round trip, and 200 kB at 1 MB/s takes 200 ms on
    // the shared downstream link.
    assert.ok(elapsed >= 60 + 200, `only ${elapsed} ms`);
    assert.ok(elapsed < 2_000, `${elapsed} ms`);
  } finally {
    await proxy.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
