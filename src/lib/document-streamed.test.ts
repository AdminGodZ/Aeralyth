import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { documentStreamed } from "./document-streamed";

let now = 80;
let frames: (() => void)[] = [];
let page: EventTarget & { readyState: string };

beforeEach(() => {
  vi.useFakeTimers();
  now = 80;
  frames = [];
  page = Object.assign(new EventTarget(), { readyState: "loading" });
  vi.stubGlobal("document", page);
  vi.stubGlobal("performance", { now: () => now });
  vi.stubGlobal("requestAnimationFrame", (frame: () => void) =>
    frames.push(frame),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Whether the promise has resolved by now. */
async function settled(promise: Promise<void>) {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

it("does not wait for a document that has arrived", async () => {
  page.readyState = "interactive";
  expect(await settled(documentStreamed())).toBe(true);
});

it("waits for the page to arrive and the frame that may reveal it", async () => {
  const streamed = documentStreamed();
  await vi.advanceTimersByTimeAsync(100);
  expect(await settled(streamed)).toBe(false);
  page.dispatchEvent(new Event("DOMContentLoaded"));
  expect(await settled(streamed)).toBe(false);
  frames[0]();
  expect(await settled(streamed)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("gives up 300 ms after the navigation, also without frames", async () => {
  const streamed = documentStreamed();
  await vi.advanceTimersByTimeAsync(219);
  page.dispatchEvent(new Event("DOMContentLoaded"));
  expect(await settled(streamed)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await settled(streamed)).toBe(true);

  now = 301;
  expect(await settled(documentStreamed())).toBe(true);
});
