import type {
  VaultDownloadPlan,
  VaultEntryType,
  VaultLinkShareMaterial,
  VaultMetadataPlan,
} from "@/features/vault/protocol";
import { SHARE_LINK_ACCESS_HEADER } from "@/features/vault/share-link-key";

/** A node as served to a share-link viewer: the share's wrappers only. */
export type VaultLinkPlan = VaultMetadataPlan & {
  link: VaultLinkShareMaterial;
  parentId?: string | null;
};

export type VaultLinkRoot = {
  shareId: string;
  epoch: number;
  rootNodeId: string;
  entryType: VaultEntryType;
  accessScope: "public" | "account";
  expiresAt: string | null;
  plan: VaultLinkPlan;
};

export type VaultLinkChildrenPage = {
  entries: VaultLinkPlan[];
  nextCursor: string | null;
  hasMore: boolean;
  /** Items the owner's devices have not prepared for the link yet. */
  pendingCount: number;
};

export type VaultLinkFailure =
  | "not-found"
  | "expired"
  | "sign-in"
  | "preparing"
  | "unavailable";

export class VaultLinkError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly failure: VaultLinkFailure,
  ) {
    super(message);
    this.name = "VaultLinkError";
  }
}

export function getVaultLinkRoot(
  shareId: string,
  accessToken: string,
  signal?: AbortSignal,
  /** The answer to this same request when the page already made it. */
  early?: Promise<Response | null>,
): Promise<VaultLinkRoot> {
  return linkRequest(linkPath(shareId), accessToken, signal, early);
}

export function getVaultLinkChildren(
  shareId: string,
  accessToken: string,
  folderId: string,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<VaultLinkChildrenPage> {
  const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
  return linkRequest(
    `${linkPath(shareId)}/folders/${encodeURIComponent(folderId)}/children${query}`,
    accessToken,
    signal,
  );
}

export function getVaultLinkDownloadPlan(
  shareId: string,
  accessToken: string,
  nodeId: string,
  signal?: AbortSignal,
): Promise<VaultDownloadPlan & { link: VaultLinkShareMaterial }> {
  return linkRequest(
    `${linkPath(shareId)}/nodes/${encodeURIComponent(nodeId)}/download-plan`,
    accessToken,
    signal,
  );
}

function linkPath(shareId: string): string {
  return `/api/vault-links/${encodeURIComponent(shareId)}`;
}

async function linkRequest<T>(
  url: string,
  accessToken: string,
  signal?: AbortSignal,
  early?: Promise<Response | null>,
): Promise<T> {
  let response: Response;
  try {
    response =
      (await early) ??
      (await fetch(url, {
        cache: "no-store",
        credentials: "same-origin",
        headers: { [SHARE_LINK_ACCESS_HEADER]: accessToken },
        signal,
      }));
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new VaultLinkError(
      "Aeralyth could not be reached. Check your connection and try again.",
      0,
      "unavailable",
    );
  }
  if (!response.ok) {
    const message = (await response.text().catch(() => "")).trim();
    throw new VaultLinkError(
      message ||
        `The share link request failed with status ${response.status}.`,
      response.status,
      failureOf(response.status),
    );
  }
  return (await response.json()) as T;
}

function failureOf(status: number): VaultLinkFailure {
  switch (status) {
    case 400:
    case 403:
    case 404:
      return "not-found";
    case 410:
      return "expired";
    case 401:
      return "sign-in";
    case 409:
      return "preparing";
    default:
      return "unavailable";
  }
}
