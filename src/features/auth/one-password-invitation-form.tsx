"use client";

import { ArrowRight, KeyRound, LoaderCircle } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { HydratedSubmitButton } from "@/components/ui/hydrated-submit-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createCredential } from "@/features/auth/account-credentials";
import {
  hasPasswordLength,
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_BYTES,
  PASSWORD_LENGTH,
} from "@/features/auth/account-password";
import { acceptInvitation } from "@/features/auth/invitation";
import { VaultCryptoClient } from "@/features/vault/vault-client";

export function OnePasswordInvitationForm({
  token,
  username,
}: {
  token: string;
  username: string;
}) {
  const clientRef = useRef<VaultCryptoClient | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      void clientRef.current?.close();
      clientRef.current = null;
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = String(data.get("password") ?? "");
    const confirmation = String(data.get("password_confirmation") ?? "");

    if (password !== confirmation) {
      setError("The passwords do not match.");
      return;
    }
    if (!hasPasswordLength(password)) {
      setError(`Use a password ${PASSWORD_LENGTH}.`);
      return;
    }

    setBusy(true);
    setError(null);
    try {
      if (!clientRef.current) clientRef.current = new VaultCryptoClient();
      const created = await createCredential(
        clientRef.current,
        username,
        password,
      );
      const name = await acceptInvitation({ ...created, token });
      window.location.assign(`/login?username=${encodeURIComponent(name)}`);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The account could not be created.",
      );
      setBusy(false);
    }
  }

  return (
    <form method="post" className="space-y-5" onSubmit={submit}>
      {error ? (
        <Alert variant="destructive">
          <AlertTitle>Account setup failed</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <div className="space-y-2">
        <Label htmlFor="password">Password</Label>
        <div className="relative">
          <KeyRound
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={MIN_PASSWORD_BYTES}
            maxLength={MAX_PASSWORD_BYTES}
            required
            autoFocus
            disabled={busy}
            className="h-11 pl-10"
          />
        </div>
      </div>
      <div className="space-y-2">
        <Label htmlFor="password-confirmation">Confirm password</Label>
        <Input
          id="password-confirmation"
          name="password_confirmation"
          type="password"
          autoComplete="new-password"
          minLength={MIN_PASSWORD_BYTES}
          maxLength={MAX_PASSWORD_BYTES}
          required
          disabled={busy}
          className="h-11"
        />
      </div>
      <p className="text-sm text-muted-foreground">
        This password signs you in and unlocks your encrypted files on this
        device.
      </p>
      <HydratedSubmitButton size="lg" className="w-full" disabled={busy}>
        {busy ? (
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        ) : (
          <ArrowRight className="size-4" aria-hidden="true" />
        )}
        {busy ? "Creating account..." : "Create account"}
      </HydratedSubmitButton>
    </form>
  );
}
