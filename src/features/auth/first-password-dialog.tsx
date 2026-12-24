"use client";

import { KeyRound, LoaderCircle } from "lucide-react";
import { type FormEvent, useId } from "react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { HydratedSubmitButton } from "@/components/ui/hydrated-submit-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  MAX_PASSWORD_BYTES,
  MIN_PASSWORD_BYTES,
} from "@/features/auth/account-password";

/** The step between a temporary password and the vault of a new account. */
export function FirstPasswordDialog({
  open,
  busy,
  error,
  onChoose,
}: {
  open: boolean;
  busy: boolean;
  error: string | null;
  onChoose(password: string, confirmation: string): void;
}) {
  const passwordId = useId();
  const confirmationId = useId();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    onChoose(
      String(data.get("new_password") ?? ""),
      String(data.get("new_password_confirmation") ?? ""),
    );
  }

  return (
    <Dialog open={open}>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <form method="post" className="contents" onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Choose your password</DialogTitle>
            <DialogDescription>
              An administrator set the password you just used. Choose your own
              now. It signs you in from here on and encrypts your files, so only
              you should know it.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor={passwordId}>New password</Label>
              <Input
                id={passwordId}
                name="new_password"
                type="password"
                autoComplete="new-password"
                minLength={MIN_PASSWORD_BYTES}
                maxLength={MAX_PASSWORD_BYTES}
                required
                autoFocus
                disabled={busy}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor={confirmationId}>Confirm new password</Label>
              <Input
                id={confirmationId}
                name="new_password_confirmation"
                type="password"
                autoComplete="new-password"
                minLength={MIN_PASSWORD_BYTES}
                maxLength={MAX_PASSWORD_BYTES}
                required
                disabled={busy}
              />
            </div>
            {error ? (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <HydratedSubmitButton disabled={busy}>
              {busy ? (
                <LoaderCircle
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <KeyRound className="size-4" aria-hidden="true" />
              )}
              {busy ? "Saving..." : "Save and continue"}
            </HydratedSubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
