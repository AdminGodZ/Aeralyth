"use client";

import {
  ArrowRight,
  CircleAlert,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  Mail,
  ShieldCheck,
} from "lucide-react";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { provePassword } from "@/features/auth/account-credentials";
import {
  type AccountAuthInfo,
  type AccountLoginResult,
  getAccountAuthInfo,
  INVALID_CREDENTIALS_MESSAGE,
} from "@/features/auth/auth-api";
import {
  chooseFirstPassword,
  FirstPasswordSavedError,
  firstPasswordProblem,
  needsFirstPassword,
} from "@/features/auth/first-password";
import { FirstPasswordDialog } from "@/features/auth/first-password-dialog";
import { leaveDashboardDocument } from "@/features/auth/leave-session";
import { OlderAccountDialog } from "@/features/auth/older-account-dialog";
import {
  type SignedIn,
  type SignInAttempt,
  signIn,
  signInWithOlderAccount,
} from "@/features/auth/sign-in";
import { endArrival, expectDashboard } from "@/features/auth/sign-in-arrival";
import {
  arrivedWhole,
  SignInPreparation,
} from "@/features/auth/sign-in-preparation";
import { SIGN_IN_TRANSITION } from "@/features/auth/sign-in-transition";
import type { VaultUnlockMaterial } from "@/features/vault/protocol";
import {
  getUnlockMaterial,
  rewrapVault,
  rewrapVaultPassword,
  setupVault,
} from "@/features/vault/vault-api";
import {
  VaultCryptoClient,
  VaultWorkerError,
} from "@/features/vault/vault-client";
import {
  type DashboardVaultStart,
  startVaultForDashboard,
} from "@/features/vault/vault-early-start";
import { persistVaultResumeSession } from "@/features/vault/vault-resume-client";
import { vaultSessionStorage } from "@/features/vault/vault-session";
import { useCameWithDocument } from "@/lib/use-came-with-document";
import { cn } from "@/lib/utils";

/** Where the API sends a sign-in that did not start from a share link. */
const DASHBOARD_HOME = "/files";

type PendingMigration = {
  login: AccountLoginResult;
  material: VaultUnlockMaterial;
  password: string;
  /** The salt the account's credential was made with, if the vault shares it. */
  passwordSalt?: string;
};

/** A sign-in with a password that its owner still has to replace. */
type PendingFirstPassword = {
  attempt: SignInAttempt;
  signedIn: SignedIn;
};

type PendingNavigation = {
  next: string;
  recoveryCode: string;
};

export function OnePasswordLoginForm({
  backendUnavailable,
  initialInvalidCredentials,
  initialUsername,
  nextPath,
}: {
  backendUnavailable: boolean;
  initialInvalidCredentials: boolean;
  initialUsername?: string;
  nextPath?: string;
}) {
  const router = useRouter();
  // The dashboard may open in place once, from a page that came with the
  // document: the router keeps what it fetched for one session, and only a
  // full load keeps that from the next person who signs in here.
  const openInPlaceRef = useRef(useCameWithDocument());
  const clientRef = useRef<VaultCryptoClient | null>(null);
  const [working, setBusy] = useState(false);
  // Opening the dashboard in place is part of the sign-in for the visitor. It
  // ends by itself if the server sends the router back here.
  const [opening, startOpening] = useTransition();
  const busy = working || opening;
  const [error, setError] = useState<string | null>(
    initialInvalidCredentials ? INVALID_CREDENTIALS_MESSAGE : null,
  );
  // The attempt the API just refused. Any such attempt, whatever the account,
  // can be repeated the older way, but only once the visitor confirms it.
  const [refusedAttempt, setRefusedAttempt] = useState<SignInAttempt | null>(
    null,
  );
  const [confirmingOlderAccount, setConfirmingOlderAccount] = useState(false);
  const [pendingFirstPassword, setPendingFirstPassword] =
    useState<PendingFirstPassword | null>(null);
  const [pendingMigration, setPendingMigration] =
    useState<PendingMigration | null>(null);
  const [migrationMode, setMigrationMode] = useState<"password" | "recovery">(
    "password",
  );
  const [migrationSecret, setMigrationSecret] = useState("");
  const [pendingNavigation, setPendingNavigation] =
    useState<PendingNavigation | null>(null);
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);

  const getClient = useCallback(() => {
    if (!clientRef.current) {
      const client = new VaultCryptoClient(() => {
        if (clientRef.current === client) clientRef.current = null;
      });
      clientRef.current = client;
    }
    return clientRef.current;
  }, []);

  const prove = useCallback(
    (username: string, password: string, info: AccountAuthInfo) =>
      provePassword(getClient(), username, password, info),
    [getClient],
  );
  const [preparation] = useState(
    () => new SignInPreparation(getAccountAuthInfo, prove),
  );
  const fieldsRef = useRef({
    username: initialUsername ?? "",
    password: "",
  });

  /** Starts what the submit will need once the form shows it is filled in. */
  function prepareSignIn(
    form: HTMLFormElement | null,
    { proof }: { proof: boolean },
  ) {
    if (!form || busy) return;
    const { username, password } = readCredentials(form);
    preparation.prepareAccount(username);
    if (proof) preparation.prepareProof(username, password);
  }

  function fieldChanged(form: HTMLFormElement | null) {
    setError(null);
    setRefusedAttempt(null);
    setConfirmingOlderAccount(false);
    if (!form) return;
    const previous = fieldsRef.current;
    const current = readCredentials(form);
    fieldsRef.current = current;
    if (arrivedWhole(previous.password, current.password))
      prepareSignIn(form, { proof: true });
    else if (previous.password !== current.password)
      preparation.prepareAfterPause(current.username, current.password);
    else if (arrivedWhole(previous.username, current.username))
      prepareSignIn(form, { proof: false });
  }

  useEffect(() => leaveDashboardDocument(), []);

  // This page only goes once the one after it is there.
  useEffect(() => endArrival, []);

  useEffect(() => {
    // Boot the worker and its WASM while the user types. A worker that fails
    // to start before submit is dropped and the submit starts a fresh one.
    if (!backendUnavailable) {
      try {
        getClient();
      } catch {
        // The submit retries and reports the failure.
      }
    }
    return () => {
      void clientRef.current?.close();
      clientRef.current = null;
      preparation.clear();
    };
  }, [backendUnavailable, getClient, preparation]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const attempt: SignInAttempt = {
      ...readCredentials(form),
      remember: new FormData(form).get("remember") !== null,
      next: nextPath,
    };
    await enter(attempt, () => signIn(attempt, preparation));
  }

  /** The visitor confirmed that this account is from before the change. */
  async function continueWithOlderAccount() {
    if (busy || !refusedAttempt) return;
    // The upgrade changes what the dashboard says, so it gets a full load.
    openInPlaceRef.current = false;
    await enter(refusedAttempt, () =>
      signInWithOlderAccount(refusedAttempt, getClient()),
    );
  }

  async function enter(
    attempt: SignInAttempt,
    authenticate: () => Promise<SignedIn>,
  ) {
    setBusy(true);
    setError(null);
    setConfirmingOlderAccount(false);
    // The dashboard's worker compiles while the sign-in is on its way.
    const dashboard =
      openInPlaceRef.current &&
      (attempt.next ?? DASHBOARD_HOME) === DASHBOARD_HOME
        ? startVaultForDashboard()
        : null;
    let opensInPlace = false;
    try {
      const signedIn = await authenticate();
      setRefusedAttempt(null);
      if (needsFirstPassword(signedIn.login.user)) {
        setPendingFirstPassword({ attempt, signedIn });
        return;
      }
      opensInPlace = await openAccount(attempt.password, signedIn, dashboard);
    } catch (failure) {
      preparation.clear();
      const message =
        failure instanceof Error ? failure.message : "Sign in failed.";
      setError(message);
      setRefusedAttempt(
        message === INVALID_CREDENTIALS_MESSAGE ? attempt : null,
      );
    } finally {
      if (!opensInPlace) dashboard?.discard();
      setBusy(false);
    }
  }

  async function replaceTemporaryPassword(
    password: string,
    confirmation: string,
  ) {
    if (!pendingFirstPassword || busy) return;
    const { attempt, signedIn } = pendingFirstPassword;
    const problem = firstPasswordProblem(
      password,
      confirmation,
      attempt.password,
    );
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const renewed = await chooseFirstPassword(
        attempt,
        signedIn,
        password,
        getClient(),
      );
      // What is left is creating the vault, and signing in again does that too.
      setPendingFirstPassword(null);
      await openAccount(password, renewed);
    } catch (failure) {
      if (failure instanceof FirstPasswordSavedError)
        setPendingFirstPassword(null);
      setError(
        failure instanceof Error
          ? failure.message
          : "The password could not be changed.",
      );
    } finally {
      // The salt it was asked for belongs to the old password.
      preparation.clear();
      setBusy(false);
    }
  }

  /**
   * Unlocks or creates the vault of a signed-in account and moves on. Returns
   * whether the dashboard opens in this document and takes over `dashboard`.
   */
  async function openAccount(
    password: string,
    { login, proof }: SignedIn,
    dashboard: DashboardVaultStart | null = null,
  ): Promise<boolean> {
    const client = getClient();
    if (!login.user.vaultConfigured) {
      // With the salt of the account, one calculation serves both.
      const setup = await client.setup(password, proof.passwordSalt);
      const created = await setupVault(login.csrfToken, setup.payload, proof);
      await persistLoginVaultSession(client, login, created.vaultVersion);
      setPendingNavigation({
        next: login.next,
        recoveryCode: setup.recoveryCode,
      });
      return false;
    }

    const material = login.unlockMaterial ?? (await getUnlockMaterial());
    const opensInPlace = dashboard !== null && login.next === DASHBOARD_HOME;
    // The dashboard then shows without a document load.
    if (opensInPlace) {
      openInPlaceRef.current = false;
      dashboard.handOver(material);
      // Its page loads while Argon2id runs, unless signing in did that already:
      // the vault then opens at once, and the page would be asked for twice.
      if (proof.passwordSalt !== material.kdf.salt)
        router.prefetch(login.next, { kind: "full" });
    }
    try {
      const unlocked = await client.unlock(password, material);
      await persistLoginVaultSession(client, login, unlocked.vaultVersion);
      if (opensInPlace) {
        expectDashboard();
        startOpening(() =>
          router.replace(login.next, { transitionTypes: [SIGN_IN_TRANSITION] }),
        );
      } else navigate(login.next);
      return opensInPlace;
    } catch (failure) {
      if (
        failure instanceof VaultWorkerError &&
        failure.code === "INVALID_PASSWORD"
      ) {
        setPendingMigration({
          login,
          material,
          password,
          passwordSalt: proof.passwordSalt,
        });
        setMigrationSecret("");
        return false;
      }
      throw failure;
    }
  }

  async function migrateVault(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pendingMigration || busy) return;
    setBusy(true);
    setError(null);
    try {
      const client = getClient();
      if (migrationMode === "password") {
        const payload = await client.rewrapPassword(
          migrationSecret,
          pendingMigration.password,
          pendingMigration.material,
          pendingMigration.passwordSalt,
        );
        const rewrapped = await rewrapVaultPassword(
          pendingMigration.login.csrfToken,
          payload,
        );
        await persistLoginVaultSession(
          client,
          pendingMigration.login,
          rewrapped.vaultVersion,
        );
        navigate(pendingMigration.login.next);
      } else {
        const recovered = await client.recover(
          migrationSecret,
          pendingMigration.password,
          pendingMigration.material,
          pendingMigration.passwordSalt,
        );
        const rewrapped = await rewrapVault(
          pendingMigration.login.csrfToken,
          recovered.payload,
        );
        await persistLoginVaultSession(
          client,
          pendingMigration.login,
          rewrapped.vaultVersion,
        );
        setPendingNavigation({
          next: pendingMigration.login.next,
          recoveryCode: recovered.recoveryCode,
        });
        setPendingMigration(null);
      }
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "The vault migration failed.",
      );
    } finally {
      setBusy(false);
    }
  }

  const signInError = pendingMigration || pendingFirstPassword ? null : error;

  return (
    <>
      <div className="px-7 pt-10 pb-6 text-center sm:px-9">
        <h2 className="text-3xl font-semibold tracking-tight">Welcome back</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {!signInError && "Sign in to your account"}
          <span
            id="login-error"
            role="alert"
            className="flex items-center justify-center gap-1.5 text-destructive"
          >
            {signInError && (
              <>
                <CircleAlert className="size-4 shrink-0" aria-hidden="true" />
                <span className="text-balance wrap-anywhere">
                  {signInError}
                </span>
              </>
            )}
          </span>
        </p>
      </div>
      <div className="relative">
        <form
          method="post"
          className="space-y-5 px-7 pb-9 sm:px-9"
          aria-busy={busy}
          onSubmit={submit}
        >
          <div className="space-y-2">
            <Label htmlFor="username" className="text-foreground">
              Username
            </Label>
            <div className="group/input relative overflow-hidden rounded-2xl">
              <Mail
                className="pointer-events-none absolute left-4 top-1/2 z-20 size-4 -translate-y-1/2 text-primary"
                aria-hidden="true"
              />
              <Input
                id="username"
                name="username"
                type="text"
                autoComplete="username"
                defaultValue={initialUsername}
                aria-describedby={signInError ? "login-error" : undefined}
                onChange={(event) => fieldChanged(event.currentTarget.form)}
                onBlur={(event) =>
                  prepareSignIn(event.currentTarget.form, { proof: false })
                }
                placeholder="john.doe"
                required
                disabled={busy || backendUnavailable}
                className="h-12 rounded-2xl border-white/[0.07] bg-background/70 pl-11 pr-4 text-base shadow-[inset_0_1px_0_rgb(255_255_255/0.06)] backdrop-blur-md focus-visible:border-white/[0.07] focus-visible:ring-0"
              />
              <InputShimmer />
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="password" className="text-foreground">
              Password
            </Label>
            <div className="group/input relative overflow-hidden rounded-2xl">
              <LockKeyhole
                className="pointer-events-none absolute left-4 top-1/2 z-20 size-4 -translate-y-1/2 text-primary"
                aria-hidden="true"
              />
              <Input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                aria-describedby={signInError ? "login-error" : undefined}
                onChange={(event) => fieldChanged(event.currentTarget.form)}
                placeholder="Enter your password..."
                required
                disabled={busy || backendUnavailable}
                className="h-12 rounded-2xl border-white/[0.07] bg-background/70 pl-11 pr-4 text-base shadow-[inset_0_1px_0_rgb(255_255_255/0.06)] backdrop-blur-md focus-visible:border-white/[0.07] focus-visible:ring-0"
              />
              <InputShimmer />
            </div>
          </div>

          <div className="login-remember-field group/field flex items-center gap-3">
            <Checkbox
              id="remember"
              name="remember"
              disabled={busy || backendUnavailable}
              className="login-remember size-5 rounded-[5px] border-white/[0.07] bg-background/20 shadow-[inset_0_1px_0_rgb(255_255_255/0.06)] backdrop-blur-md"
            />
            <Label
              htmlFor="remember"
              className="text-sm font-normal text-muted-foreground"
            >
              Keep me signed in
            </Label>
          </div>

          <HydratedSubmitButton
            size="lg"
            disabled={busy || backendUnavailable}
            onPointerEnter={(event) =>
              prepareSignIn(event.currentTarget.form, { proof: true })
            }
            onFocus={(event) =>
              prepareSignIn(event.currentTarget.form, { proof: true })
            }
            className="login-submit h-12 w-full gap-2 rounded-2xl bg-zinc-100 text-base text-zinc-950 shadow-none hover:bg-zinc-200 focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-offset-2 focus-visible:ring-offset-login-panel active:not-aria-[haspopup]:translate-y-0 active:bg-zinc-300"
          >
            <span
              className="login-submit-content"
              key={busy ? "busy" : "ready"}
            >
              {busy ? (
                <LoaderCircle
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {busy ? "Unlocking..." : "Sign in"}
              {!busy ? (
                <ArrowRight
                  className="login-submit-arrow size-4"
                  aria-hidden="true"
                />
              ) : null}
            </span>
          </HydratedSubmitButton>
        </form>
        {/* Sits in the space under the form, so the form stays where it is. */}
        {refusedAttempt && !busy ? (
          <Button
            type="button"
            variant="link"
            className="absolute inset-x-0 bottom-0 mx-auto h-9 w-fit text-xs font-normal text-muted-foreground hover:text-foreground"
            onClick={() => setConfirmingOlderAccount(true)}
          >
            Sign in with an older account
          </Button>
        ) : null}
      </div>

      <OlderAccountDialog
        open={confirmingOlderAccount}
        username={refusedAttempt?.username ?? ""}
        onCancel={() => setConfirmingOlderAccount(false)}
        onConfirm={() => void continueWithOlderAccount()}
      />

      <FirstPasswordDialog
        open={pendingFirstPassword !== null}
        busy={busy}
        error={error}
        onChoose={(password, confirmation) =>
          void replaceTemporaryPassword(password, confirmation)
        }
      />

      <Dialog open={pendingMigration !== null}>
        <DialogContent
          showCloseButton={false}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <form method="post" className="contents" onSubmit={migrateVault}>
            <DialogHeader>
              <DialogTitle>Connect your encrypted vault</DialogTitle>
              <DialogDescription>
                Aeralyth now uses your account password to unlock files. Enter
                your previous vault password once to update the encrypted key.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-3">
              <Label htmlFor="vault-migration-secret">
                {migrationMode === "password"
                  ? "Previous vault password"
                  : "Recovery key"}
              </Label>
              <Input
                id="vault-migration-secret"
                type={migrationMode === "password" ? "password" : "text"}
                value={migrationSecret}
                onChange={(event) => setMigrationSecret(event.target.value)}
                autoComplete={
                  migrationMode === "password" ? "current-password" : "off"
                }
                required
                disabled={busy}
                autoFocus
              />
              {error ? (
                <p className="text-sm text-destructive" role="alert">
                  {error}
                </p>
              ) : null}
              <Button
                type="button"
                variant="link"
                className="h-auto w-fit px-0"
                disabled={busy}
                onClick={() => {
                  setMigrationMode((mode) =>
                    mode === "password" ? "recovery" : "password",
                  );
                  setMigrationSecret("");
                  setError(null);
                }}
              >
                {migrationMode === "password"
                  ? "Use recovery key"
                  : "Use previous vault password"}
              </Button>
            </div>
            <DialogFooter>
              <HydratedSubmitButton disabled={busy || !migrationSecret}>
                {busy ? (
                  <LoaderCircle
                    className="size-4 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <KeyRound className="size-4" aria-hidden="true" />
                )}
                {busy ? "Updating..." : "Update and continue"}
              </HydratedSubmitButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingNavigation !== null}>
        <DialogContent
          showCloseButton={false}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>Store your recovery key</DialogTitle>
            <DialogDescription>
              This key is shown once. It restores encrypted files if you forget
              your account password.
            </DialogDescription>
          </DialogHeader>
          <code className="block break-all rounded-lg border bg-muted p-4 text-sm">
            {pendingNavigation?.recoveryCode}
          </code>
          <div className="flex items-start gap-3 text-sm">
            <Checkbox
              checked={recoveryConfirmed}
              onCheckedChange={(checked) =>
                setRecoveryConfirmed(checked === true)
              }
            />
            <span>I stored this recovery key outside Aeralyth.</span>
          </div>
          <DialogFooter>
            <Button
              type="button"
              disabled={!recoveryConfirmed}
              onClick={() => {
                if (pendingNavigation) navigate(pendingNavigation.next);
              }}
            >
              <ShieldCheck className="size-4" aria-hidden="true" />
              Continue
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function InputShimmer() {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-y-0 left-0 z-10 w-[170%] rounded-2xl",
        "bg-[linear-gradient(100deg,transparent_0%,rgb(255_255_255/0.025)_18%,rgb(255_255_255/0.13)_46%,rgb(255_255_255/0.055)_66%,transparent_100%)]",
        "opacity-0 group-focus-within/input:animate-[input-shimmer-sweep_820ms_ease-out]",
      )}
    />
  );
}

async function persistLoginVaultSession(
  client: VaultCryptoClient,
  login: AccountLoginResult,
  vaultVersion: number,
) {
  await persistVaultResumeSession(
    client,
    login.csrfToken,
    login.user.vaultAutoLockMinutes,
    vaultVersion,
    vaultSessionStorage(login.user.vaultAutoLockMinutes) ??
      window.sessionStorage,
  );
}

function readCredentials(form: HTMLFormElement) {
  const data = new FormData(form);
  return {
    username: String(data.get("username") ?? "").trim(),
    password: String(data.get("password") ?? ""),
  };
}

function navigate(next: string) {
  window.location.assign(next);
}
