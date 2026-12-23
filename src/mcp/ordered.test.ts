import { describe, expect, it } from "vitest";

import { inBatches, inOrder } from "@/mcp/ordered";

async function* numbers(count: number, taken: number[] = []) {
  for (let value = 0; value < count; value += 1) {
    taken.push(value);
    yield value;
  }
}

async function collect<Item>(source: AsyncIterable<Item>): Promise<Item[]> {
  const items: Item[] = [];
  for await (const item of source) items.push(item);
  return items;
}

const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

describe("inOrder", () => {
  it("keeps the order while working on several items", async () => {
    let running = 0;
    let most = 0;
    const results = await collect(
      inOrder(numbers(12), 4, async (value) => {
        running += 1;
        most = Math.max(most, running);
        await wait(value % 3 === 0 ? 6 : 1);
        running -= 1;
        return value * 2;
      }),
    );
    expect(results).toEqual(Array.from({ length: 12 }, (_, i) => i * 2));
    expect(most).toBe(4);
  });

  it("stops reading the source soon after its reader leaves", async () => {
    const taken: number[] = [];
    for await (const value of inOrder(
      numbers(1_000, taken),
      3,
      async (item) => item,
    )) {
      if (value === 5) break;
    }
    await wait(5);
    expect(taken.length).toBeLessThan(12);
  });

  it("reports a failed item in its turn", async () => {
    const seen: number[] = [];
    await expect(async () => {
      for await (const value of inOrder(numbers(5), 5, async (item) => {
        if (item === 2) throw new Error("item 2");
        await wait(3);
        return item;
      })) {
        seen.push(value);
      }
    }).rejects.toThrow("item 2");
    expect(seen).toEqual([0, 1]);
  });

  it("reports a failing source after the items before it", async () => {
    async function* broken() {
      yield 1;
      throw new Error("source");
    }
    const seen: number[] = [];
    await expect(async () => {
      for await (const value of inOrder(broken(), 2, async (item) => item)) {
        seen.push(value);
      }
    }).rejects.toThrow("source");
    expect(seen).toEqual([1]);
  });
});

describe("inBatches", () => {
  it("limits batches by count and by weight", async () => {
    const limits = { maxItems: 3, maxWeight: 9, weigh: (item: number) => item };
    expect(await collect(inBatches(numbers(8), limits))).toEqual([
      [0, 1, 2],
      [3, 4],
      [5],
      [6],
      [7],
    ]);
    expect(await collect(inBatches(numbers(0), limits))).toEqual([]);
  });
});
