"use client";

import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import type { VaultMetadataReference } from "@/features/vault/protocol";
import type { VaultCryptoClient } from "@/features/vault/vault-client";

/**
 * Says so when the server lists items in an older version than this browser
 * has opened before. Every version is signed, so only that memory can tell.
 */
export function VaultOutdatedNotice({
  client,
  references,
}: {
  client: Pick<VaultCryptoClient, "findOutdated" | "acceptOutdated">;
  references: VaultMetadataReference[];
}) {
  const [outdated, setOutdated] = useState<string[]>([]);

  useEffect(() => {
    let current = true;
    client.findOutdated(references).then(
      (nodeIds) => {
        if (current) setOutdated(nodeIds);
      },
      // The vault may lock while this is being checked.
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [client, references]);

  if (outdated.length === 0) return null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-4 py-2 text-sm"
    >
      <p>
        {outdated.length === 1
          ? "One item here is older than the version this browser opened before."
          : `${outdated.length} items here are older than the versions this browser opened before.`}{" "}
        That is expected after a backup was restored. Otherwise the server is
        returning old data.
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          setOutdated([]);
          client.acceptOutdated(outdated).catch(() => undefined);
        }}
      >
        Accept these versions
      </Button>
    </div>
  );
}
