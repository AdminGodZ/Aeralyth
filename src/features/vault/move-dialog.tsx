"use client";

import { ChevronRight, Folder, LoaderCircle } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type { FolderContents } from "@/features/vault/vault-folder-listing";
import type { MovePreparation } from "@/features/vault/vault-move-preparation";
import { isAbortError } from "@/lib/abort";

export type MoveItem = {
  id: string;
  name: string;
  entryType: "file" | "folder";
  parentId: string | null;
};

type Listing =
  | { status: "loading"; folderId: string | null }
  | { status: "ready"; folderId: string | null; contents: FolderContents }
  | { status: "error"; folderId: string | null; message: string };

/** How long the pointer rests on a folder before its listing is read. */
const FOLDER_REST_MS = 50;

/**
 * Picks the folder to move items into. It opens on the folder the items are
 * in; clicking a folder opens it, the path above leads back up, and "Move
 * here" moves everything into the folder that is open.
 */
export function MoveDialog({
  items,
  startFolderId,
  preparation,
  onMove,
  onClose,
}: {
  items: MoveItem[];
  startFolderId: string | null;
  /** Reads folders ahead of the clicks that open them and of the move. */
  preparation: MovePreparation;
  /** Resolves once everything moved; a rejection keeps the dialog open. */
  onMove(destinationId: string | null): Promise<void>;
  onClose(): void;
}) {
  const [folderId, setFolderId] = useState(startFolderId);
  const [listing, setListing] = useState<Listing>({
    status: "loading",
    folderId: startFolderId,
  });
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const movingIds = new Set(items.map((item) => item.id));
  const restTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(() => () => clearTimeout(restTimerRef.current), []);
  const prepareMoveInto = useEffectEvent((contents: FolderContents) => {
    if (
      items.every((item) => item.parentId === folderId) ||
      contents.path.some((crumb) => movingIds.has(crumb.id))
    )
      return;
    preparation.rest([...movingIds], folderId);
  });

  useEffect(() => {
    let left = false;
    preparation.folder(folderId).folders.then(
      (contents) => {
        if (left) return;
        setListing({ status: "ready", folderId, contents });
        prepareMoveInto(contents);
      },
      (failure: unknown) => {
        if (left || isAbortError(failure)) return;
        setListing({
          status: "error",
          folderId,
          message:
            failure instanceof Error && failure.message
              ? failure.message
              : "The folder could not be opened.",
        });
      },
    );
    return () => {
      left = true;
      preparation.leave();
    };
  }, [folderId, preparation]);

  // A folder read ahead shows at once, without a loading state in between.
  const settled =
    listing.folderId === folderId && listing.status !== "loading"
      ? null
      : preparation.settledFolders(folderId);
  const current: Listing | null = settled
    ? { status: "ready", folderId, contents: settled }
    : listing.folderId === folderId
      ? listing
      : null;
  const path = current?.status === "ready" ? current.contents.path : [];
  const insideMovedFolder = path.some((crumb) => movingIds.has(crumb.id));
  const alreadyHere = items.every((item) => item.parentId === folderId);
  const canMoveHere =
    current?.status === "ready" && !insideMovedFolder && !alreadyHere;
  const title =
    items.length === 1
      ? `Move “${items[0].name}”`
      : `Move ${items.length} items`;

  function open(nextFolderId: string | null): void {
    if (moving) return;
    setError(null);
    setFolderId(nextFolderId);
  }

  /** Handlers that read a folder once the pointer rests on it. */
  function intent(nextFolderId: string | null) {
    const read = () => {
      clearTimeout(restTimerRef.current);
      if (nextFolderId === folderId || moving) return;
      preparation.prefetch(nextFolderId);
    };
    return {
      onPointerEnter: () => {
        clearTimeout(restTimerRef.current);
        restTimerRef.current = setTimeout(read, FOLDER_REST_MS);
      },
      onPointerLeave: () => clearTimeout(restTimerRef.current),
      onPointerDown: read,
    };
  }

  async function moveHere(): Promise<void> {
    if (!canMoveHere || moving) return;
    setError(null);
    setMoving(true);
    try {
      await onMove(folderId);
      onClose();
    } catch (failure) {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : "The items could not be moved.",
      );
    } finally {
      setMoving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(isOpen) => {
        if (!isOpen && !moving) onClose();
      }}
    >
      <DialogContent className="gap-4 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="truncate pr-6">{title}</DialogTitle>
          <DialogDescription>
            Choose a folder, then move here.
          </DialogDescription>
        </DialogHeader>
        <nav
          aria-label="Destination folder path"
          className="flex min-w-0 flex-wrap items-center gap-1 text-sm"
        >
          <button
            type="button"
            className="rounded-sm px-1 font-medium text-muted-foreground transition-colors hover:text-foreground disabled:text-foreground"
            disabled={folderId === null}
            onClick={() => open(null)}
            {...intent(null)}
          >
            Files
          </button>
          {path.map((crumb, index) => (
            <span key={crumb.id} className="flex min-w-0 items-center gap-1">
              <ChevronRight
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <button
                type="button"
                className="max-w-40 truncate rounded-sm px-1 text-muted-foreground transition-colors hover:text-foreground disabled:font-medium disabled:text-foreground"
                disabled={index === path.length - 1}
                onClick={() => open(crumb.id)}
                {...intent(crumb.id)}
              >
                {crumb.name}
              </button>
            </span>
          ))}
        </nav>
        <div
          className="h-64 divide-y overflow-auto rounded-md border"
          aria-busy={current?.status !== "ready" || undefined}
        >
          {current?.status === "ready" ? (
            current.contents.entries.length > 0 ? (
              current.contents.entries.map((folder) => {
                const isMoving = movingIds.has(folder.id);
                return (
                  <button
                    key={folder.id}
                    type="button"
                    disabled={isMoving || moving}
                    onClick={() => open(folder.id)}
                    {...(isMoving ? {} : intent(folder.id))}
                    className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
                  >
                    <Folder
                      className="size-4 shrink-0 text-primary"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {folder.name}
                    </span>
                    {isMoving ? (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        Being moved
                      </span>
                    ) : (
                      <ChevronRight
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })
            ) : (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                No folders here.
              </p>
            )
          ) : current?.status === "error" ? (
            <p
              role="alert"
              className="px-3 py-6 text-center text-sm text-destructive"
            >
              {current.message}
            </p>
          ) : (
            <div className="grid gap-3 p-3" aria-hidden="true">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-4 w-36" />
            </div>
          )}
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : insideMovedFolder ? (
          <p className="text-sm text-muted-foreground">
            A folder can't be moved into itself.
          </p>
        ) : alreadyHere && current?.status === "ready" ? (
          <p className="text-sm text-muted-foreground">
            {items.length === 1 ? "It's" : "They're"} already in this folder.
          </p>
        ) : null}
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={moving}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!canMoveHere || moving}
            onClick={() => void moveHere()}
          >
            {moving ? (
              <LoaderCircle
                className="size-4 animate-spin"
                aria-hidden="true"
              />
            ) : null}
            {moving ? "Moving…" : "Move here"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
