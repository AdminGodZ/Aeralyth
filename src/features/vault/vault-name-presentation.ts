export type VaultNamedNode = {
  name: string;
  e2eeState: "legacy" | "staged" | "encrypted";
  entryType: "file" | "folder";
};

export type VaultNameResolution =
  | { status: "ready"; name: string }
  | { status: "unavailable" };

export type VaultNamePresentation =
  | { status: "ready" | "locked" | "unavailable"; name: string }
  | { status: "pending"; name: null };

export function getVaultNamePresentation({
  node,
  unlocked,
  unlocking = false,
  resolution,
}: {
  node: VaultNamedNode;
  unlocked: boolean;
  /**
   * The vault is being unlocked or resumed right now. Names are on their way,
   * so they show as pending instead of flashing a "Locked" label that the
   * real name replaces a moment later.
   */
  unlocking?: boolean;
  resolution?: VaultNameResolution;
}): VaultNamePresentation {
  if (node.e2eeState !== "encrypted") {
    return { status: "ready", name: node.name };
  }

  if (!unlocked) {
    return unlocking
      ? { status: "pending", name: null }
      : { status: "locked", name: lockedName(node.entryType) };
  }

  if (!resolution) {
    return { status: "pending", name: null };
  }

  if (resolution.status === "unavailable") {
    return { status: "unavailable", name: "Name unavailable" };
  }

  return resolution;
}

function lockedName(entryType: "file" | "folder"): string {
  return entryType === "file" ? "Locked file" : "Locked folder";
}
