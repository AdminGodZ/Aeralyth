// Pure helpers for the browser page-load gate (performance/page-load.mjs):
// reading the budget file, summarising repeated samples and comparing each
// summary with its budget. Kept free of browser code so it is unit tested.

import { readFile } from "node:fs/promises";

const UNITS = new Set(["ms", "bytes", "requests"]);

/** Reads and validates `performance/page-load-budgets.json`. */
export async function readBudgetFile(path) {
  return parseBudgets(JSON.parse(await readFile(path, "utf8")));
}

export function parseBudgets(value) {
  const fail = (message) => {
    throw new Error(`Invalid page-load budgets: ${message}`);
  };
  if (!value || typeof value !== "object") fail("expected an object");
  const { network, runs, budgets } = value;
  if (!Number.isInteger(runs) || runs < 1 || runs > 25)
    fail("runs must be an integer from 1 through 25");
  for (const key of [
    "latencyMs",
    "downloadBytesPerSecond",
    "uploadBytesPerSecond",
  ]) {
    if (!Number.isFinite(network?.[key]) || network[key] < 0)
      fail(`network.${key} must be a non-negative number`);
  }
  if (!budgets || typeof budgets !== "object" || !Object.keys(budgets).length)
    fail("budgets must name at least one metric");
  for (const [name, budget] of Object.entries(budgets)) {
    if (!/^[a-z][a-z0-9-]*$/u.test(name)) fail(`bad metric name ${name}`);
    if (!UNITS.has(budget?.unit))
      fail(`${name}.unit must be ms, bytes or requests`);
    if (!Number.isFinite(budget.max) || budget.max < 0)
      fail(`${name}.max must be a non-negative number`);
    if (typeof budget.description !== "string" || !budget.description)
      fail(`${name}.description is required`);
  }
  return value;
}

/**
 * Median, minimum and maximum of repeated samples. The gate compares the
 * median: one slow run on a shared CI runner must not fail a change, while a
 * change that slows every run does.
 */
export function summarize(samples) {
  if (!samples.length) throw new Error("No samples to summarize");
  for (const sample of samples) {
    if (!Number.isFinite(sample) || sample < 0)
      throw new Error(`Invalid sample ${sample}`);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2
      ? sorted[middle]
      : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    runs: sorted.length,
    median,
    min: sorted[0],
    max: sorted.at(-1),
    samples,
  };
}

/**
 * Compares every budgeted metric with its measured median. A budgeted metric
 * that was never measured is a violation too, so a renamed step or a broken
 * selector cannot quietly switch a budget off.
 */
export function evaluateBudgets(measured, budgets) {
  const rows = [];
  const violations = [];
  for (const [name, budget] of Object.entries(budgets)) {
    const summary = measured[name];
    if (!summary) {
      violations.push(`${name}: not measured`);
      rows.push({ name, budget, summary: null, passed: false });
      continue;
    }
    const passed = summary.median <= budget.max;
    if (!passed) {
      violations.push(
        `${name}: median ${format(summary.median, budget.unit)} is over the ${format(budget.max, budget.unit)} budget (${budget.description})`,
      );
    }
    rows.push({ name, budget, summary, passed });
  }
  for (const name of Object.keys(measured)) {
    if (!budgets[name]) violations.push(`${name}: measured without a budget`);
  }
  return { rows, violations };
}

export function format(value, unit) {
  if (unit === "requests") {
    const count = Math.round(value * 10) / 10;
    return `${count} ${count === 1 ? "request" : "requests"}`;
  }
  if (unit === "bytes") {
    return value >= 1024
      ? `${(value / 1024).toFixed(1)} KiB`
      : `${Math.round(value)} B`;
  }
  return `${Math.round(value)} ms`;
}

/** A Markdown table for the GitHub job summary. */
export function markdownSummary({ rows, violations }, network) {
  const lines = [
    "### Page load budgets",
    "",
    `Headless Chromium with ${network.latencyMs} ms added per request, ${Math.round((network.downloadBytesPerSecond * 8) / 1e6)} Mbit/s down. The gate compares each median with its budget.`,
    "",
    "| Metric | Median | Min | Max | Budget | Result |",
    "| :-- | --: | --: | --: | --: | :-- |",
  ];
  for (const { name, budget, summary, passed } of rows) {
    const cell = (value) => (summary ? format(value, budget.unit) : "–");
    lines.push(
      `| ${name} | ${cell(summary?.median)} | ${cell(summary?.min)} | ${cell(summary?.max)} | ${format(budget.max, budget.unit)} | ${passed ? "Pass" : "Fail"} |`,
    );
  }
  if (violations.length) {
    lines.push("", ...violations.map((violation) => `- ${violation}`));
  }
  return `${lines.join("\n")}\n`;
}
