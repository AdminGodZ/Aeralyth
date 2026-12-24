"use client";

import {
  Check,
  Copy,
  Globe2,
  Link2,
  LoaderCircle,
  LockKeyhole,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useRealtimeActivity } from "@/features/realtime/realtime-provider";
import { formatShareDateTime } from "@/features/sharing/share-dates";
import { keptRecipients } from "@/features/vault/kept-recipients";
import { formatKeyFingerprint } from "@/features/vault/key-fingerprint";
import {
  randomPrefixedId,
  type VaultShareRecipient,
} from "@/features/vault/protocol";
import { shareLinkUrl } from "@/features/vault/share-link-key";
import {
  abortVaultEpochRotation,
  beginVaultEpochRotation,
  createVaultShareLink,
  getOwnedVaultShareLinks,
  getOwnedVaultShares,
  getPendingVaultEpochRotation,
  getVaultSharePlan,
  getVaultSharePreparationPlans,
  publishVaultEpochRotation,
  revokeVaultShareLink,
  trustVaultIdentity,
  type VaultEpochRotationPlan,
  type VaultOwnedShare,
  type VaultOwnedShareLink,
  type VaultShareLinkScope,
} from "@/features/vault/vault-api";
import { VaultWorkerError } from "@/features/vault/vault-client";
import { useVault } from "@/features/vault/vault-provider";

type VaultShareDialogProps = {
  open: boolean;
  onOpenChange(open: boolean): void;
  nodeId: string;
  nodeName: string;
  currentUserId: string;
  csrfToken: string;
};

/** Someone who keeps access and whose keys the new share key would go to. */
type UnconfirmedContact = {
  contact: VaultShareRecipient;
  /** Continues the revocation once the keys are confirmed. */
  retry(): Promise<void>;
};

type ExpirationChoice = "3600" | "86400" | "604800" | "2592000" | "never";

const EXPIRATION_OPTIONS: Array<{ value: ExpirationChoice; label: string }> = [
  { value: "3600", label: "1 hour" },
  { value: "86400", label: "1 day" },
  { value: "604800", label: "7 days" },
  { value: "2592000", label: "30 days" },
  { value: "never", label: "Never" },
];

const SCOPE_OPTIONS: Array<{ value: VaultShareLinkScope; label: string }> = [
  { value: "public", label: "Anyone with the link" },
  { value: "account", label: "Signed-in Aeralyth users" },
];

export function VaultShareDialog(props: VaultShareDialogProps) {
  const controller = useVaultShareDialogController(props);
  return <VaultShareDialogView {...controller} />;
}

function useVaultShareDialogController({
  open,
  onOpenChange,
  nodeId,
  nodeName,
  currentUserId,
  csrfToken,
}: VaultShareDialogProps) {
  const vault = useVault();
  const [accessScope, setAccessScope] = useState<VaultShareLinkScope>("public");
  const [expiration, setExpiration] = useState<ExpirationChoice>("604800");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{
    completedNodes: number;
    totalNodes: number;
  } | null>(null);
  useRealtimeActivity(busy);
  const [error, setError] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedContact | null>(
    null,
  );
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [links, setLinks] = useState<VaultOwnedShareLink[]>([]);
  const [ownedShares, setOwnedShares] = useState<VaultOwnedShare[]>([]);
  const sharesCursorRef = useRef<string | null>(null);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const activeBusyRequestRef = useRef<number | null>(null);
  const shareRequestRef = useRef(0);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hasMoreShares, setHasMoreShares] = useState(false);
  const [loadingMoreShares, setLoadingMoreShares] = useState(false);

  function beginBusyRequest(): number | null {
    if (activeBusyRequestRef.current !== null) return null;
    if (loadMoreControllerRef.current) {
      loadMoreControllerRef.current.abort();
      loadMoreControllerRef.current = null;
      setLoadingMoreShares(false);
    }
    const requestId = ++shareRequestRef.current;
    activeBusyRequestRef.current = requestId;
    setBusy(true);
    return requestId;
  }

  function finishBusyRequest(requestId: number): void {
    if (
      shareRequestRef.current !== requestId ||
      activeBusyRequestRef.current !== requestId
    ) {
      return;
    }
    activeBusyRequestRef.current = null;
    setProgress(null);
    setBusy(false);
  }

  useEffect(() => {
    if (!open) return;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLoadingMoreShares(false);
    const controller = new AbortController();
    void getOwnedVaultShareLinks(nodeId, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setLinks(next);
      })
      .catch(() => undefined);
    void getOwnedVaultShares(nodeId, undefined, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) {
          setOwnedShares(page.shares);
          sharesCursorRef.current = page.nextCursor;
          setHasMoreShares(page.hasMore);
        }
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      shareRequestRef.current += 1;
      activeBusyRequestRef.current = null;
      setBusy(false);
      setProgress(null);
    };
  }, [nodeId, open]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  function markCopied(id: string): void {
    setCopiedId(id);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopiedId(null), 2000);
  }

  async function createLink(): Promise<void> {
    if (!vault.client) return;
    const requestId = beginBusyRequest();
    if (requestId === null) return;
    setError(null);
    setCreatedUrl(null);
    try {
      const plan = await getVaultSharePlan(nodeId);
      if (shareRequestRef.current !== requestId) return;
      const plans = await getVaultSharePreparationPlans(csrfToken, plan.nodes);
      if (shareRequestRef.current !== requestId) return;
      setProgress({ completedNodes: 0, totalNodes: plan.nodes.length });
      const shareId = randomPrefixedId("shr_");
      const material = await vault.client.createShareLinkMaterial(
        {
          shareId,
          rootNodeId: nodeId,
          senderId: currentUserId,
          nodes: plan.nodes,
          plans,
        },
        {
          onProgress(next) {
            if (shareRequestRef.current === requestId) setProgress(next);
          },
        },
      );
      try {
        if (shareRequestRef.current !== requestId) return;
        await createVaultShareLink(csrfToken, {
          shareId,
          rootNodeId: nodeId,
          accessHash: material.accessHash,
          accessScope,
          expiresAt:
            expiration === "never"
              ? null
              : Date.now() + Number(expiration) * 1000,
          wrappers: material.wrappers,
          ownerEpochKey: material.ownerEpochKey,
        });
        const url = shareLinkUrl(window.location.origin, shareId, material);
        if (shareRequestRef.current !== requestId) return;
        setCreatedUrl(url);
        await copyText(url)
          .then(() => markCopied("created"))
          .catch(() => undefined);
      } finally {
        material.linkKey.fill(0);
      }
      const next = await getOwnedVaultShareLinks(nodeId);
      if (shareRequestRef.current === requestId) setLinks(next);
    } catch (failure) {
      if (shareRequestRef.current === requestId) {
        setError(
          failure instanceof Error
            ? failure.message
            : "The share link could not be created.",
        );
      }
    } finally {
      // This helper resets the loading state only for the request owned by this finally.
      // react-doctor-disable-next-line react-doctor/no-loading-flag-reset-outside-finally
      finishBusyRequest(requestId);
    }
  }

  async function copyLink(link: VaultOwnedShareLink): Promise<void> {
    if (!vault.client || !link.ownerEpochKey) return;
    setError(null);
    try {
      const secret = await vault.client.revealShareLinkKey({
        shareId: link.shareId,
        epoch: link.epoch,
        rootNodeId: nodeId,
        wrapperId: link.ownerEpochKey.wrapperId,
        ciphertext: link.ownerEpochKey.ciphertext,
      });
      try {
        await copyText(
          shareLinkUrl(window.location.origin, link.shareId, secret),
        );
      } finally {
        secret.linkKey.fill(0);
      }
      markCopied(link.shareId);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The link could not be copied.",
      );
    }
  }

  async function turnOffLink(link: VaultOwnedShareLink): Promise<void> {
    const requestId = beginBusyRequest();
    if (requestId === null) return;
    setError(null);
    try {
      await revokeVaultShareLink(csrfToken, link.shareId);
      if (shareRequestRef.current !== requestId) return;
      setLinks((current) =>
        current.filter((entry) => entry.shareId !== link.shareId),
      );
      setCreatedUrl(null);
    } catch (failure) {
      if (shareRequestRef.current === requestId) {
        setError(
          failure instanceof Error
            ? failure.message
            : "The link could not be turned off.",
        );
      }
    } finally {
      // This helper resets the loading state only for the request owned by this finally.
      // react-doctor-disable-next-line react-doctor/no-loading-flag-reset-outside-finally
      finishBusyRequest(requestId);
    }
  }

  async function revoke(
    share: VaultOwnedShare,
    recipientId: string,
  ): Promise<void> {
    if (!vault.client) return;
    const requestId = beginBusyRequest();
    if (requestId === null) return;
    setError(null);
    setUnconfirmed(null);
    let pendingEpoch: number | null = null;
    let retained: VaultShareRecipient[] = [];
    try {
      const plan = await beginVaultEpochRotation(
        csrfToken,
        share.shareId,
        recipientId,
      );
      pendingEpoch = plan.pendingEpoch;
      retained = keptRecipients(plan, share.recipients, recipientId);
      await completeRotation(share, plan, retained, requestId);
    } catch (failure) {
      if (pendingEpoch !== null) {
        await abortVaultEpochRotation(
          csrfToken,
          share.shareId,
          pendingEpoch,
        ).catch(() => undefined);
      }
      if (
        shareRequestRef.current === requestId &&
        !askToConfirm(failure, retained, () => revoke(share, recipientId))
      ) {
        setError(
          failure instanceof Error
            ? failure.message
            : "The recipient could not be revoked.",
        );
      }
    } finally {
      // This helper resets the loading state only for the request owned by this finally.
      // react-doctor-disable-next-line react-doctor/no-loading-flag-reset-outside-finally
      finishBusyRequest(requestId);
    }
  }

  async function resumeRotation(share: VaultOwnedShare): Promise<void> {
    if (!vault.client) return;
    const requestId = beginBusyRequest();
    if (requestId === null) return;
    setError(null);
    setUnconfirmed(null);
    let retained: VaultShareRecipient[] = [];
    try {
      const plan = await getPendingVaultEpochRotation(share.shareId);
      retained = keptRecipients(
        plan,
        share.recipients,
        share.pendingRevokedRecipientId,
      );
      await completeRotation(share, plan, retained, requestId);
    } catch (failure) {
      if (
        shareRequestRef.current === requestId &&
        !askToConfirm(failure, retained, () => resumeRotation(share))
      ) {
        setError(
          failure instanceof Error
            ? failure.message
            : "The pending revocation could not be resumed.",
        );
      }
    } finally {
      // This helper resets the loading state only for the request owned by this finally.
      // react-doctor-disable-next-line react-doctor/no-loading-flag-reset-outside-finally
      finishBusyRequest(requestId);
    }
  }

  /** Shows the keys to compare when the vault has no confirmation of them. */
  function askToConfirm(
    failure: unknown,
    retained: VaultShareRecipient[],
    retry: () => Promise<void>,
  ): boolean {
    if (
      !(failure instanceof VaultWorkerError) ||
      failure.code !== "CONTACT_UNCONFIRMED"
    )
      return false;
    const contact = retained.find(({ userId }) =>
      failure.message.endsWith(`:${userId}`),
    );
    if (!contact) return false;
    setUnconfirmed({ contact, retry });
    return true;
  }

  async function confirmContact(): Promise<void> {
    if (!vault.client || !unconfirmed) return;
    const { contact, retry } = unconfirmed;
    const requestId = beginBusyRequest();
    if (requestId === null) return;
    setError(null);
    let confirmed = false;
    try {
      await trustVaultIdentity(
        csrfToken,
        contact,
        await vault.client.acceptContact(contact),
      );
      confirmed = true;
    } catch (failure) {
      if (shareRequestRef.current === requestId) {
        setError(
          failure instanceof Error
            ? failure.message
            : "The key could not be confirmed.",
        );
      }
    } finally {
      // This helper resets the loading state only for the request owned by this finally.
      // react-doctor-disable-next-line react-doctor/no-loading-flag-reset-outside-finally
      finishBusyRequest(requestId);
    }
    if (confirmed && shareRequestRef.current === requestId) await retry();
  }

  async function cancelRotation(share: VaultOwnedShare): Promise<void> {
    if (share.pendingEpoch === null) return;
    const requestId = beginBusyRequest();
    if (requestId === null) return;
    setError(null);
    try {
      await abortVaultEpochRotation(
        csrfToken,
        share.shareId,
        share.pendingEpoch,
      );
      await refreshOwnedShares(requestId);
    } catch (failure) {
      if (shareRequestRef.current === requestId) {
        setError(
          failure instanceof Error
            ? failure.message
            : "The pending revocation could not be canceled.",
        );
      }
    } finally {
      // This helper resets the loading state only for the request owned by this finally.
      // react-doctor-disable-next-line react-doctor/no-loading-flag-reset-outside-finally
      finishBusyRequest(requestId);
    }
  }

  async function completeRotation(
    share: VaultOwnedShare,
    plan: VaultEpochRotationPlan,
    recipients: VaultShareRecipient[],
    requestId: number,
  ): Promise<void> {
    if (!vault.client) throw new Error("Unlock the vault first.");
    const plans = await getVaultSharePreparationPlans(csrfToken, plan.nodes);
    if (shareRequestRef.current === requestId) {
      setProgress({ completedNodes: 0, totalNodes: plan.nodes.length });
    }
    const material = await vault.client.rotateShareMaterial(
      {
        shareId: share.shareId,
        rootNodeId: nodeId,
        senderId: currentUserId,
        epoch: plan.pendingEpoch,
        recordVersion: plan.recordVersion,
        previousRecordHash: plan.previousRecordHash,
        recipients,
        nodes: plan.nodes,
        plans,
      },
      {
        onProgress(next) {
          if (shareRequestRef.current === requestId) setProgress(next);
        },
      },
    );
    await publishVaultEpochRotation(
      csrfToken,
      share.shareId,
      plan.pendingEpoch,
      {
        fenceSnapshotHash: plan.fenceSnapshotHash,
        ...material,
      },
    );
    await refreshOwnedShares(requestId);
  }

  async function refreshOwnedShares(shareRequestId?: number): Promise<void> {
    const page = await getOwnedVaultShares(nodeId);
    if (
      shareRequestId !== undefined &&
      shareRequestRef.current !== shareRequestId
    ) {
      return;
    }
    setOwnedShares(page.shares);
    sharesCursorRef.current = page.nextCursor;
    setHasMoreShares(page.hasMore);
  }

  async function loadMoreShares(): Promise<void> {
    const cursor = sharesCursorRef.current;
    if (busy || !cursor || loadMoreControllerRef.current) return;
    const requestId = shareRequestRef.current;
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setLoadingMoreShares(true);
    setError(null);
    try {
      const page = await getOwnedVaultShares(nodeId, cursor, controller.signal);
      if (controller.signal.aborted || shareRequestRef.current !== requestId) {
        return;
      }
      setOwnedShares((current) => [
        ...current,
        ...page.shares.filter(
          (share) => !current.some((entry) => entry.shareId === share.shareId),
        ),
      ]);
      sharesCursorRef.current = page.nextCursor;
      setHasMoreShares(page.hasMore);
    } catch (failure) {
      if (!controller.signal.aborted && shareRequestRef.current === requestId) {
        setError(
          failure instanceof Error
            ? failure.message
            : "More people with access could not be loaded.",
        );
      }
    } finally {
      if (loadMoreControllerRef.current === controller) {
        loadMoreControllerRef.current = null;
      }
      if (shareRequestRef.current === requestId) {
        // The controller ref blocks every newer load-more request until this finally runs.
        // react-doctor-disable-next-line react-doctor/no-unowned-async-error-clear, react-doctor/no-loading-flag-reset-outside-finally
        setLoadingMoreShares(false);
      }
    }
  }

  function close(next: boolean): void {
    if (busy) return;
    onOpenChange(next);
    if (!next) {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      shareRequestRef.current += 1;
      setCreatedUrl(null);
      setError(null);
      setUnconfirmed(null);
      setProgress(null);
      setLoadingMoreShares(false);
    }
  }

  return {
    open,
    nodeName,
    accessScope,
    setAccessScope,
    expiration,
    setExpiration,
    busy,
    progress,
    error,
    unconfirmed,
    confirmContact,
    dismissUnconfirmed: () => setUnconfirmed(null),
    createdUrl,
    copiedId,
    links,
    ownedShares,
    hasMoreShares,
    loadingMoreShares,
    loadMoreShares,
    createLink,
    copyLink,
    copyCreated: () => {
      if (!createdUrl) return;
      void copyText(createdUrl)
        .then(() => markCopied("created"))
        .catch(() => setError("The link could not be copied."));
    },
    turnOffLink,
    revoke,
    resumeRotation,
    cancelRotation,
    close,
  };
}

async function copyText(value: string): Promise<void> {
  await navigator.clipboard.writeText(value);
}

function VaultShareDialogView({
  open,
  nodeName,
  accessScope,
  setAccessScope,
  expiration,
  setExpiration,
  busy,
  progress,
  error,
  unconfirmed,
  confirmContact,
  dismissUnconfirmed,
  createdUrl,
  copiedId,
  links,
  ownedShares,
  hasMoreShares,
  loadingMoreShares,
  loadMoreShares,
  createLink,
  copyLink,
  copyCreated,
  turnOffLink,
  revoke,
  resumeRotation,
  cancelRotation,
  close,
}: ReturnType<typeof useVaultShareDialogController>) {
  const hasRecipients = ownedShares.some(
    (share) => share.recipients.length > 0,
  );
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Link2 className="size-5 text-primary" aria-hidden="true" />
            Share {nodeName}
          </DialogTitle>
          <DialogDescription>
            Anyone with the link can view and download it. The decryption key is
            part of the link, so Aeralyth can&apos;t read what you share.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="vault-share-scope">Who can open it</Label>
            <Select
              value={accessScope}
              onValueChange={(value) =>
                setAccessScope(value as VaultShareLinkScope)
              }
              disabled={busy}
            >
              <SelectTrigger id="vault-share-scope" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SCOPE_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="vault-share-expiration">Expires after</Label>
            <Select
              value={expiration}
              onValueChange={(value) =>
                setExpiration(value as ExpirationChoice)
              }
              disabled={busy}
            >
              <SelectTrigger id="vault-share-expiration" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRATION_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {createdUrl ? (
          <div className="space-y-2">
            <Label htmlFor="vault-share-created">New link</Label>
            <div className="flex gap-2">
              <Input
                id="vault-share-created"
                value={createdUrl}
                readOnly
                onFocus={(event) => event.currentTarget.select()}
                className="font-mono text-xs"
              />
              <Button type="button" variant="secondary" onClick={copyCreated}>
                {copiedId === "created" ? (
                  <Check className="size-4" aria-hidden="true" />
                ) : (
                  <Copy className="size-4" aria-hidden="true" />
                )}
                {copiedId === "created" ? "Copied" : "Copy"}
              </Button>
            </div>
          </div>
        ) : null}

        {links.length > 0 ? (
          <div className="space-y-2">
            <Label>Links</Label>
            <div className="divide-y rounded-md border">
              {links.map((link) => (
                <ShareLinkRow
                  key={link.shareId}
                  link={link}
                  busy={busy}
                  copied={copiedId === link.shareId}
                  onCopy={() => void copyLink(link)}
                  onTurnOff={() => void turnOffLink(link)}
                />
              ))}
            </div>
          </div>
        ) : null}

        {hasRecipients ? (
          <div className="space-y-2">
            <Label>People with access</Label>
            {ownedShares.some((share) => share.status === "rotating") ? (
              <Alert>
                <RotateCcw className="size-4" aria-hidden="true" />
                <AlertTitle>Revocation pending</AlertTitle>
                <AlertDescription>
                  Finish the key rotation to revoke future access, or cancel it
                  to restore uploads.
                </AlertDescription>
              </Alert>
            ) : null}
            <div className="divide-y rounded-md border">
              {ownedShares.flatMap((share) =>
                share.recipients.map((recipient) => (
                  <div
                    key={`${share.shareId}-${recipient.userId}`}
                    className="flex items-center justify-between gap-3 px-3 py-2"
                  >
                    <span className="truncate text-sm font-medium">
                      {recipient.username}
                    </span>
                    {share.status === "rotating" &&
                    share.pendingRevokedRecipientId === recipient.userId ? (
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void resumeRotation(share)}
                        >
                          <RotateCcw className="size-4" aria-hidden="true" />
                          Resume
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          className="text-destructive hover:text-destructive"
                          disabled={busy}
                          onClick={() => void cancelRotation(share)}
                          aria-label="Cancel pending revocation"
                          title="Cancel pending revocation"
                        >
                          <X className="size-4" aria-hidden="true" />
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        className="text-destructive hover:text-destructive"
                        disabled={busy || share.status === "rotating"}
                        onClick={() => void revoke(share, recipient.userId)}
                      >
                        Revoke
                      </Button>
                    )}
                  </div>
                )),
              )}
            </div>
            {hasMoreShares ? (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                disabled={busy || loadingMoreShares}
                onClick={() => void loadMoreShares()}
              >
                {loadingMoreShares ? (
                  <LoaderCircle
                    className="size-4 animate-spin"
                    aria-hidden="true"
                  />
                ) : null}
                Load more people
              </Button>
            ) : null}
          </div>
        ) : null}

        {unconfirmed ? (
          <Alert>
            <ShieldCheck className="size-4" aria-hidden="true" />
            <AlertTitle>
              Confirm {unconfirmed.contact.username}&apos;s encryption key
            </AlertTitle>
            <AlertDescription>
              <p>
                {unconfirmed.contact.username} keeps access and gets a new key.
                Compare this fingerprint with the one in their profile settings,
                by phone or in person.
              </p>
              <p className="font-mono text-xs break-all text-foreground">
                {formatKeyFingerprint(unconfirmed.contact.fingerprintSha256)}
              </p>
              <div className="flex gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy}
                  onClick={() => void confirmContact()}
                >
                  It matches
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={dismissUnconfirmed}
                >
                  Cancel
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ) : null}

        {error ? (
          <Alert variant="destructive">
            <AlertTitle>Sharing failed</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {busy && progress ? (
          <p
            className="text-sm text-muted-foreground"
            role="status"
            aria-live="polite"
          >
            Encrypting keys for the link {progress.completedNodes}/
            {progress.totalNodes}
          </p>
        ) : null}

        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <ShieldCheck
            className="mt-0.5 size-3.5 shrink-0"
            aria-hidden="true"
          />
          Turning a link off stops new access. Copies people already downloaded
          stay with them.
        </p>

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => close(false)}
            disabled={busy}
          >
            Done
          </Button>
          <Button
            type="button"
            onClick={() => void createLink()}
            disabled={busy}
          >
            {busy ? (
              <LoaderCircle
                className="size-4 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <Link2 className="size-4" aria-hidden="true" />
            )}
            Create link
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ShareLinkRow({
  link,
  busy,
  copied,
  onCopy,
  onTurnOff,
}: {
  link: VaultOwnedShareLink;
  busy: boolean;
  copied: boolean;
  onCopy(): void;
  onTurnOff(): void;
}) {
  const ScopeIcon = link.accessScope === "public" ? Globe2 : LockKeyhole;
  const expired = link.status === "expired";
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2.5">
        <ScopeIcon
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">
            {link.accessScope === "public"
              ? "Anyone with the link"
              : "Signed-in Aeralyth users"}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {expired
              ? "Expired. Create a new link instead."
              : link.expiresAt
                ? `Expires ${formatShareDateTime(link.expiresAt)}`
                : "Never expires"}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!expired ? (
          <Button type="button" variant="ghost" size="sm" onClick={onCopy}>
            {copied ? (
              <Check className="size-4" aria-hidden="true" />
            ) : (
              <Copy className="size-4" aria-hidden="true" />
            )}
            {copied ? "Copied" : "Copy"}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-destructive hover:text-destructive"
          disabled={busy}
          onClick={onTurnOff}
          aria-label="Turn off link"
          title="Turn off link"
        >
          <Trash2 className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
