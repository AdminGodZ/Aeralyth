"use client";

import { Clock3, KeyRound, LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  getInvitationState,
  type InvitationState,
  invitationTokenFromAddress,
} from "@/features/auth/invitation";
import { OnePasswordInvitationForm } from "@/features/auth/one-password-invitation-form";

const invitationDateFormatter = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

type OpenedInvitation = { token: string; state: InvitationState };

/** Accepts the invitation whose token is in the fragment of the address. */
export function InvitationSetup() {
  const [opened, setOpened] = useState<OpenedInvitation | null>(null);

  useEffect(() => {
    let loading = new AbortController();
    async function load() {
      loading.abort();
      loading = new AbortController();
      const { signal } = loading;
      setOpened(null);
      const token = invitationTokenFromAddress(window.location.hash);
      const state: InvitationState = token
        ? await getInvitationState(token, signal)
        : { status: "invalid" };
      if (!signal.aborted) setOpened({ token: token ?? "", state });
    }
    void load();
    // Opening another invitation in this tab only changes the fragment.
    window.addEventListener("hashchange", load);
    return () => {
      loading.abort();
      window.removeEventListener("hashchange", load);
    };
  }, []);

  return <InvitationCard opened={opened} />;
}

export function InvitationCard({
  opened,
}: {
  opened: OpenedInvitation | null;
}) {
  if (opened?.state.status === "ready") {
    const { username, role, expiresAt } = opened.state.invitation;
    return (
      <Card className="gap-0 border bg-card/85 py-0 shadow-xl backdrop-blur-xl">
        <CardHeader className="border-b py-5">
          <CardTitle className="font-display text-2xl font-semibold">
            Set up your account
          </CardTitle>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <span className="font-medium text-foreground">{username}</span>
            <Badge variant="outline" className="capitalize">
              {role}
            </Badge>
            <span className="flex items-center gap-1">
              <Clock3 className="size-3.5" aria-hidden="true" />
              Expires {formatDate(expiresAt)}
            </span>
          </div>
        </CardHeader>
        <CardContent className="py-6">
          <OnePasswordInvitationForm token={opened.token} username={username} />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="gap-0 border bg-card/85 py-0 text-center shadow-xl backdrop-blur-xl">
      <CardContent
        className="flex flex-col items-center py-10"
        aria-live="polite"
        aria-busy={!opened}
      >
        <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          {opened ? (
            <KeyRound className="size-5" aria-hidden="true" />
          ) : (
            <LoaderCircle className="size-5 animate-spin" aria-hidden="true" />
          )}
        </span>
        <h1 className="mt-5 font-display text-xl font-semibold">
          {!opened
            ? "Opening your invitation"
            : opened.state.status === "invalid"
              ? "Invitation unavailable"
              : "Service unavailable"}
        </h1>
        <p className="mt-2 max-w-sm text-sm text-muted-foreground">
          {!opened
            ? "This takes a moment."
            : opened.state.status === "invalid"
              ? "This link has expired, was revoked, or has already been used."
              : "The Aeralyth API could not be reached."}
        </p>
        <Button asChild variant="outline" className="mt-6">
          <Link href="/login">Return to login</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : invitationDateFormatter.format(date);
}
