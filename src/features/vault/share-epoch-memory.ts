import type { VaultActiveShareContext } from "@/features/vault/protocol";

/**
 * How far each share has come, as this device saw it. Removing someone moves a
 * share to its next epoch, whose key they do not get, and turning a link off
 * ends its share. The server names the epoch new items are encrypted for, so
 * it must not be able to name one that is over. Share IDs are random, and
 * neither they nor the epochs are secret.
 */
const STORAGE_KEY = "aeralyth_share_epochs";
const MAX_SHARES = 2_048;
/** No epoch comes after this one. */
const ENDED = Number.MAX_SAFE_INTEGER;

/** Used alone where there is no storage, as in the MCP server. */
const highest = new Map<string, number>();
let lastStored: string | null = null;

export function rememberShareEpoch(shareId: string, epoch: number): void {
  remember([{ shareId, epoch }]);
}

export function rememberEndedShare(shareId: string): void {
  remember([{ shareId, epoch: ENDED }]);
}

/** Refuses an epoch that is over, and remembers the ones that are not. */
export function assertCurrentShareEpochs(contexts: ShareEpoch[]): void {
  readStored();
  if (contexts.some(({ shareId, epoch }) => epoch < knownEpoch(shareId))) {
    throw new Error("The server named a share key that is no longer in use.");
  }
  remember(contexts);
}

/** Node warns about its own `localStorage`, and the MCP server needs none. */
function storage(): Storage | null {
  return typeof window === "undefined" ? null : window.localStorage;
}

type ShareEpoch = Pick<VaultActiveShareContext, "shareId" | "epoch">;

function knownEpoch(shareId: string): number {
  return highest.get(shareId) ?? 0;
}

function remember(shares: ShareEpoch[]): void {
  readStored();
  const later = shares.filter(
    ({ shareId, epoch }) => epoch > knownEpoch(shareId),
  );
  if (later.length === 0) return;
  for (const { shareId, epoch } of later) {
    // The share that changed last goes last, and the first ones are dropped.
    highest.delete(shareId);
    highest.set(shareId, epoch);
  }
  for (const shareId of highest.keys()) {
    if (highest.size <= MAX_SHARES) break;
    highest.delete(shareId);
  }
  const stored = JSON.stringify([...highest]);
  try {
    storage()?.setItem(STORAGE_KEY, stored);
    lastStored = stored;
  } catch {
    // Without storage this lasts until the page closes.
  }
}

/** Takes over what other tabs and earlier visits have seen. */
function readStored(): void {
  try {
    const stored = storage()?.getItem(STORAGE_KEY) ?? null;
    if (stored === null || stored === lastStored) return;
    lastStored = stored;
    const entries: unknown = JSON.parse(stored);
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (!Array.isArray(entry)) continue;
      const [shareId, epoch] = entry;
      if (typeof shareId !== "string" || !Number.isSafeInteger(epoch)) continue;
      highest.set(shareId, Math.max(epoch, knownEpoch(shareId)));
    }
  } catch {
    // Unreadable storage counts as empty and is written again.
  }
}
