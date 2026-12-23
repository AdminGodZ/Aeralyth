/**
 * Works on up to `ahead` items at once and hands the results over in the
 * order of the source. The source is read no further than that, so stopping
 * early leaves little unused work behind.
 */
export async function* inOrder<Item, Result>(
  source: AsyncIterable<Item>,
  ahead: number,
  work: (item: Item) => Promise<Result>,
): AsyncGenerator<Result, void, undefined> {
  const results: Promise<Result>[] = [];
  let ended = false;
  let stopped = false;
  let failure: { error: unknown } | null = null;
  let notifyReader: () => void = () => undefined;
  let notifySource: () => void = () => undefined;

  void (async () => {
    try {
      for await (const item of source) {
        if (stopped) return;
        const result = work(item);
        result.catch(() => undefined);
        results.push(result);
        notifyReader();
        while (results.length >= ahead && !stopped) {
          await new Promise<void>((resolve) => {
            notifySource = resolve;
          });
        }
        if (stopped) return;
      }
    } catch (error) {
      failure = { error };
    } finally {
      ended = true;
      notifyReader();
    }
  })();

  try {
    for (;;) {
      while (results.length === 0 && !ended) {
        await new Promise<void>((resolve) => {
          notifyReader = resolve;
        });
      }
      if (results.length === 0) break;
      const result = await results[0];
      results.shift();
      notifySource();
      yield result;
    }
    if (failure) throw (failure as { error: unknown }).error;
  } finally {
    stopped = true;
    notifySource();
  }
}

/** Groups items until a batch holds `maxItems` or `maxWeight`. */
export async function* inBatches<Item>(
  source: AsyncIterable<Item>,
  {
    maxItems,
    maxWeight,
    weigh,
  }: { maxItems: number; maxWeight: number; weigh(item: Item): number },
): AsyncGenerator<Item[], void, undefined> {
  let batch: Item[] = [];
  let weight = 0;
  for await (const item of source) {
    const next = weigh(item);
    if (
      batch.length > 0 &&
      (batch.length >= maxItems || weight + next > maxWeight)
    ) {
      yield batch;
      batch = [];
      weight = 0;
    }
    batch.push(item);
    weight += next;
  }
  if (batch.length > 0) yield batch;
}
