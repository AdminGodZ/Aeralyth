import { type ReactNode, ViewTransition } from "react";

/** Marks the one navigation that opens the dashboard from the sign-in page. */
export const SIGN_IN_TRANSITION = "sign-in";

const onSignIn = (className: string) => ({
  [SIGN_IN_TRANSITION]: className,
  default: "none",
});

/**
 * The page a sign-in leaves. Both halves only answer to that navigation, so
 * nothing moves when someone changes sections or the router refreshes a page.
 */
export function SignInDeparture({ children }: { children: ReactNode }) {
  return (
    <ViewTransition default="none" exit={onSignIn("sign-in-departure")}>
      {children}
    </ViewTransition>
  );
}

/** The page a sign-in opens: it shows in the wake of a front of fire. */
export function SignInArrival({ children }: { children: ReactNode }) {
  return (
    <ViewTransition default="none" enter={onSignIn("sign-in-arrival")}>
      {children}
    </ViewTransition>
  );
}
