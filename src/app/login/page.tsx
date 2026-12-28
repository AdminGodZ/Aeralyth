import { CircleAlert, ShieldCheck } from "lucide-react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { LedMatrixBackground } from "@/components/led-matrix-background";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { popupSurfaceClassName } from "@/components/ui/popup-surface";
import { needsFirstPassword } from "@/features/auth/first-password";
import { OnePasswordLoginForm } from "@/features/auth/one-password-login-form";
import { getSafeShareReturnPath } from "@/features/auth/share-return-path";
import { SignInDeparture } from "@/features/auth/sign-in-transition";
import { getAuthState } from "@/lib/api";
import { cn } from "@/lib/utils";

export const metadata: Metadata = {
  title: "Login",
  description: "Sign in to Aeralyth.",
};

export const dynamic = "force-dynamic";

type LoginPageProps = {
  // A parameter that is in the address twice arrives as an array.
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const resolvedSearchParams = await searchParams;
  const parameter = (name: string) =>
    [resolvedSearchParams?.[name]].flat().at(0);
  const error = parameter("error");
  const nextPath = getSafeShareReturnPath(parameter("next"));
  const authState = await getAuthState();
  const signedInUser =
    authState.status === "authenticated" ? authState.user : null;

  if (signedInUser && !needsFirstPassword(signedInUser)) {
    redirect(nextPath ?? "/files");
  }
  // Someone who left before choosing a password signs in once more.
  const username = parameter("username") ?? signedInUser?.username;

  if (error === "backend" && authState.status !== "unavailable") {
    const cleanParams = new URLSearchParams({
      ...(username ? { username } : {}),
      ...(nextPath ? { next: nextPath } : {}),
    });
    redirect(cleanParams.size ? `/login?${cleanParams}` : "/login");
  }

  const backendUnavailable = authState.status === "unavailable";
  const invalidCredentials = !backendUnavailable && error === "invalid";
  const passwordChanged =
    !invalidCredentials && parameter("password") === "changed";
  const loginAlertMessage = backendUnavailable
    ? "Backend unavailable. Start the Actix API and try again."
    : passwordChanged
      ? "Password changed. Sign in with your new password."
      : null;

  return (
    <SignInDeparture>
      <main className="dark login-page relative isolate min-h-dvh w-full overflow-hidden bg-black text-foreground">
        <LedMatrixBackground />
        {loginAlertMessage ? (
          <Alert
            className={cn(
              popupSurfaceClassName,
              "fixed left-1/2 top-5 z-50 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 rounded-full px-5 py-3 shadow-[0_24px_80px_rgb(0_0_0/0.2)] ring-0",
              backendUnavailable
                ? "border-destructive/40 text-destructive"
                : "border-white/15 text-foreground",
            )}
          >
            <div className="flex items-center justify-center gap-2">
              {backendUnavailable ? (
                <CircleAlert className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
              )}
              <AlertDescription
                className={cn(
                  "text-center leading-none",
                  backendUnavailable ? "text-destructive" : "text-foreground",
                )}
              >
                {loginAlertMessage}
              </AlertDescription>
            </div>
          </Alert>
        ) : null}
        <div className="relative z-10 mx-auto grid min-h-dvh w-full max-w-6xl items-center px-5 py-10 sm:px-8">
          <section className="grid flex-1 items-center gap-10 py-10 lg:grid-cols-[minmax(0,1fr)_minmax(360px,420px)] lg:items-stretch">
            <div className="hidden max-w-xl flex-col lg:flex">
              {/* The background lights the Aeralyth mark inside this space. */}
              <div data-led-anchor className="h-72 w-full xl:h-80" />

              <h1 className="mt-8 text-5xl font-semibold leading-[1.05] tracking-tight">
                Private cloud access
              </h1>
              <p className="mt-5 max-w-md text-lg leading-7 text-muted-foreground">
                Your secure space for files, storage, and private Aeralyth
                workspace access.
              </p>
            </div>

            <div className="login-card max-w-md justify-self-center lg:justify-self-end">
              <OnePasswordLoginForm
                backendUnavailable={backendUnavailable}
                initialInvalidCredentials={invalidCredentials}
                initialUsername={username}
                nextPath={nextPath ?? undefined}
              />
            </div>
          </section>
        </div>
      </main>
    </SignInDeparture>
  );
}
