import { expect, it, vi } from "vitest";

import { readFolderAhead } from "./use-folder-read-ahead";

function watch(state: { unchanged: boolean }) {
  return vi.fn(() => () => state.unchanged);
}

it("hands over what it read while the folder stays the same", async () => {
  const read = vi.fn(async () => ["a.txt"]);
  const watchFolder = watch({ unchanged: true });
  const ahead = readFolderAhead("folder", watchFolder, read);

  expect(watchFolder).toHaveBeenCalledExactlyOnceWith("folder");
  await expect(ahead.contents()).resolves.toEqual(["a.txt"]);
  // A refused name keeps the dialog open; the next attempt needs no request.
  await expect(ahead.contents()).resolves.toEqual(["a.txt"]);
  expect(read).toHaveBeenCalledOnce();
});

it("drops what it read once the folder changed, even during the read", async () => {
  const state = { unchanged: true };
  let finish: (names: string[]) => void = () => undefined;
  const ahead = readFolderAhead(
    null,
    watch(state),
    () => new Promise<string[]>((resolve) => (finish = resolve)),
  );
  const waiting = ahead.contents();
  state.unchanged = false;
  finish(["a.txt"]);

  await expect(waiting).resolves.toBeNull();
  await expect(ahead.contents()).resolves.toBeNull();
});

it("reads nothing while the event stream is down", async () => {
  const read = vi.fn(async () => ["a.txt"]);
  const ahead = readFolderAhead(null, watch({ unchanged: false }), read);

  await expect(ahead.contents()).resolves.toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it("treats a failed or stopped read as nothing read", async () => {
  let signal: AbortSignal | undefined;
  const ahead = readFolderAhead(null, watch({ unchanged: true }), (given) => {
    signal = given;
    return Promise.reject(new Error("offline"));
  });

  await expect(ahead.contents()).resolves.toBeNull();
  ahead.stop();
  expect(signal?.aborted).toBe(true);
});
