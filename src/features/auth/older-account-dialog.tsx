"use client";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * Asks before the one sign-in that sends a password to the server. Anything
 * but the confirming button cancels.
 */
export function OlderAccountDialog({
  open,
  username,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  username: string;
  onCancel(): void;
  onConfirm(): void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Sign in with an older account?</DialogTitle>
          <DialogDescription>
            This is for accounts created before Aeralyth changed how it signs
            people in. To upgrade such an account, your password is sent to the
            server once. After that it stays in this browser.
          </DialogDescription>
        </DialogHeader>
        <p className="wrap-anywhere">
          The same password can open your encrypted files, so only continue if
          you have not signed in to{" "}
          <span className="font-medium">{username}</span> since that change, or
          if an administrator told you that it is an old or newly set up
          account. Otherwise, cancel and check your username and password.
        </p>
        <DialogFooter>
          <Button type="button" autoFocus onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" variant="outline" onClick={onConfirm}>
            Send password and sign in
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
