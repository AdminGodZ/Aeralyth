"use client";

import { useEffect, useId, useState } from "react";

import { Label } from "@/components/ui/label";
import { formatKeyFingerprint } from "@/features/vault/key-fingerprint";
import { useVault } from "@/features/vault/vault-provider";

/**
 * This account's own key fingerprint, for the people who share with it. It
 * comes from the unlocked keys themselves: the API's word for it would be
 * worth nothing in the comparison it is meant for.
 */
export function OwnKeyFingerprint() {
  const { client, state } = useVault();
  const labelId = useId();
  const [fingerprint, setFingerprint] = useState<string | null>(null);

  useEffect(() => {
    if (state !== "unlocked" || !client) return;
    let current = true;
    client.ownKeyFingerprint().then(
      (value) => {
        if (current) setFingerprint(value);
      },
      // The vault locked in the meantime, which the text below then says.
      () => undefined,
    );
    return () => {
      current = false;
      setFingerprint(null);
    };
  }, [client, state]);

  return (
    <div className="min-w-0">
      <Label id={labelId}>Your key fingerprint</Label>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">
        Someone who shares with you for the first time can compare it with what
        they see. Read it to them by phone or in person.
      </p>
      <output
        aria-labelledby={labelId}
        className="mt-2 block min-h-5 font-mono text-xs leading-5 break-words select-all"
      >
        {fingerprint
          ? formatKeyFingerprint(fingerprint)
          : state === "unlocked"
            ? null
            : "Unlock your files to see it."}
      </output>
    </div>
  );
}
