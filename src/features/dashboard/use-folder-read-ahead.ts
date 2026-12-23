import { useEffect, useEffectEvent, useRef } from "react";

import {
  type FolderWatch,
  useFolderWatch,
} from "@/features/realtime/realtime-provider";

type ReadAhead<Contents> = {
  /** What was read, or null if it failed or the folder changed since. */
  contents(): Promise<Contents | null>;
  stop(): void;
};

/**
 * Starts reading a folder that will probably be needed soon. The contents stay
 * usable only while the realtime stream reports no change to the folder.
 */
export function readFolderAhead<Contents>(
  folderId: string | null,
  watchFolder: FolderWatch,
  read: (signal: AbortSignal) => Promise<Contents>,
): ReadAhead<Contents> {
  // Watched before the read, so a change during it counts as one too.
  const unchanged = watchFolder(folderId);
  const controller = new AbortController();
  // Without a live stream the contents could not be used, so nothing is read.
  const reading = unchanged()
    ? read(controller.signal).catch(() => null)
    : null;
  return {
    async contents() {
      if (!reading || !unchanged()) return null;
      const contents = await reading;
      return unchanged() ? contents : null;
    },
    stop: () => controller.abort(),
  };
}

/**
 * Reads a folder while a dialog over it is open, so submitting the dialog does
 * not wait for that read. The returned function gives the contents on submit,
 * read again if they could be out of date. Nothing is kept once `active` ends.
 */
export function useFolderReadAhead<Contents>(
  folderId: string | null,
  active: boolean,
  read: (signal: AbortSignal) => Promise<Contents>,
): () => Promise<Contents> {
  const watchFolder = useFolderWatch();
  const aheadRef = useRef<ReadAhead<Contents> | null>(null);
  const start = useEffectEvent(() =>
    readFolderAhead(folderId, watchFolder, read),
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: another folder needs its own read.
  useEffect(() => {
    if (!active) return;
    const ahead = start();
    aheadRef.current = ahead;
    return () => {
      ahead.stop();
      aheadRef.current = null;
    };
  }, [active, folderId]);

  return async () =>
    (await aheadRef.current?.contents()) ?? read(new AbortController().signal);
}
