"use client";

import type * as React from "react";

import { Button } from "@/components/ui/button";
import { useHydrated } from "@/lib/use-hydrated";
import { cn } from "@/lib/utils";

/**
 * The submit button of a form whose fields only this page's script may send.
 * It is disabled until that script has taken over the form, which also stops
 * the Enter key: a form does not submit while its submit button is disabled.
 * It looks ready from the start, so nothing changes on screen when it is.
 */
export function HydratedSubmitButton({
  className,
  disabled = false,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "asChild" | "type">) {
  const hydrated = useHydrated();
  return (
    <Button
      {...props}
      type="submit"
      disabled={disabled || !hydrated}
      className={cn(
        className,
        !hydrated && !disabled && "disabled:opacity-100",
      )}
    />
  );
}
