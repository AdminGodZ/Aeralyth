import type { VaultDownloadPlan } from "@/features/vault/protocol";
import type { VaultEntry } from "@/mcp/session";

/** The most entries any tool reads from one folder. */
export const MAX_FOLDER_ENTRIES = 100_000;
/** How long after it arrived an answer still serves the call that asked. */
const REUSE_MS = 2_000;
const PAGE_SIZE = 100;
/** A walk through many folders keeps only the latest of them in memory. */
const HELD_READINGS = 100;

export type FolderPage = {
  entries: VaultEntry[];
  path: string | null;
  nextCursor: string | null;
};

export type FolderContents = {
  path: string | null;
  entries: VaultEntry[];
  truncated: boolean;
};

const nameOrder = new Intl.Collator("en", { numeric: true });

/**
 * One reading of a folder. Everything in a tool call that needs the folder
 * shares it, so each page is requested once.
 */
export class FolderReading {
  private readonly pages: Promise<FolderPage>[] = [];
  private readonly controller = new AbortController();
  private followers = 0;
  private readers = 0;
  private settledAt = 0;
  private failed = false;
  private whole: Promise<FolderContents> | null = null;

  /**
   * `knownCursors` are the page boundaries an earlier reading saw. They let
   * later pages be requested along with the first one; see `load`.
   */
  constructor(
    private readonly request: (
      cursor: string | null,
      signal: AbortSignal,
    ) => Promise<FolderPage>,
    private readonly knownCursors: readonly string[] = [],
    private readonly onSettled: () => void = () => undefined,
  ) {}

  /** Whether the listing is still on its way. */
  get inFlight(): boolean {
    return this.readers > 0;
  }

  get reusable(): boolean {
    return (
      !this.failed && (this.inFlight || Date.now() - this.settledAt <= REUSE_MS)
    );
  }

  /** Keeps the requests going until every call that follows has been aborted. */
  follow(signal: AbortSignal | undefined): void {
    this.followers += 1;
    const leave = () => {
      this.followers -= 1;
      if (this.followers === 0) this.controller.abort(signal?.reason);
    };
    if (signal?.aborted) leave();
    else signal?.addEventListener("abort", leave, { once: true });
  }

  /** The folder's entries, folders first and in name order. */
  read(maxEntries: number): Promise<FolderContents> {
    if (maxEntries < MAX_FOLDER_ENTRIES) return this.collect(maxEntries);
    this.whole ??= this.collect(MAX_FOLDER_ENTRIES);
    return this.whole;
  }

  private async collect(maxEntries: number): Promise<FolderContents> {
    this.readers += 1;
    try {
      return await this.join(maxEntries);
    } catch (failure) {
      this.failed = true;
      throw failure;
    } finally {
      this.readers -= 1;
      this.settledAt = Date.now();
      if (this.readers === 0) this.onSettled();
    }
  }

  private async join(maxEntries: number): Promise<FolderContents> {
    const expected = Math.min(
      this.knownCursors.length + 1,
      Math.ceil(maxEntries / PAGE_SIZE),
    );
    for (let index = 0; index < expected; index += 1) {
      this.page(index).catch(() => undefined);
    }
    const entries: VaultEntry[] = [];
    let path: string | null = null;
    let truncated = false;
    for (let index = 0; !truncated; index += 1) {
      // Pages are joined in order; those already requested only wait here.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      const page = await this.page(index);
      if (index === 0) path = page.path;
      const room = maxEntries - entries.length;
      for (const entry of page.entries.slice(0, room)) entries.push(entry);
      truncated =
        page.entries.length > room ||
        (page.nextCursor !== null && entries.length >= maxEntries);
      if (page.nextCursor === null) break;
    }
    entries.sort(
      (left, right) =>
        Number(right.type === "folder") - Number(left.type === "folder") ||
        nameOrder.compare(left.name, right.name),
    );
    return { path, entries, truncated };
  }

  private page(index: number): Promise<FolderPage> {
    this.pages[index] ??= this.load(index);
    return this.pages[index];
  }

  private async load(index: number): Promise<FolderPage> {
    if (index === 0) return this.fetch(null);
    // A cursor names the last row of the page before it, so the page after a
    // remembered boundary can be requested early. It counts only when the
    // previous page ends at exactly that boundary again.
    const expected = this.knownCursors[index - 1];
    const early = expected === undefined ? null : this.fetch(expected);
    early?.catch(() => undefined);
    const { nextCursor } = await this.page(index - 1);
    if (nextCursor === null) throw new Error("The folder has no such page.");
    return early && nextCursor === expected ? early : this.fetch(nextCursor);
  }

  private fetch(cursor: string | null): Promise<FolderPage> {
    return this.request(cursor, this.controller.signal);
  }
}

type Held<Value> = { value: Value; changes: number };

/**
 * What one tool call has already asked the server. A path lookup, a name
 * check and the change itself often need the same listing; within a call it
 * is read once and reused briefly. Nothing here outlives the call, and any
 * change this process makes retires all of it.
 */
export class CallScope {
  private readonly readings = new Map<string | null, Held<FolderReading>>();
  private readonly plans = new Map<
    string,
    Held<{ promise: Promise<VaultDownloadPlan>; settledAt: number | null }>
  >();

  constructor(
    /** Whether the call only reads, so it may join another call's listing. */
    readonly readOnly: boolean,
  ) {}

  reading(folderId: string | null, changes: number): FolderReading | null {
    const held = this.readings.get(folderId);
    return held?.changes === changes && held.value.reusable ? held.value : null;
  }

  holdReading(
    folderId: string | null,
    value: FolderReading,
    changes: number,
  ): void {
    this.readings.delete(folderId);
    this.readings.set(folderId, { value, changes });
    if (this.readings.size <= HELD_READINGS) return;
    for (const oldest of this.readings.keys()) {
      this.readings.delete(oldest);
      return;
    }
  }

  plan(
    nodeId: string,
    changes: number,
    request: () => Promise<VaultDownloadPlan>,
  ): Promise<VaultDownloadPlan> {
    const held = this.plans.get(nodeId);
    if (
      held?.changes === changes &&
      (held.value.settledAt === null ||
        Date.now() - held.value.settledAt <= REUSE_MS)
    ) {
      return held.value.promise;
    }
    const value = {
      promise: request(),
      settledAt: null as number | null,
    };
    this.plans.set(nodeId, { value, changes });
    value.promise.then(
      () => {
        value.settledAt = Date.now();
      },
      () => {
        if (this.plans.get(nodeId)?.value === value) this.plans.delete(nodeId);
      },
    );
    return value.promise;
  }
}
