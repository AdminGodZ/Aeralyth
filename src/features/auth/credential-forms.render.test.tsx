import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { HydratedSubmitButton } from "@/components/ui/hydrated-submit-button";
import { OlderAccountDialog } from "@/features/auth/older-account-dialog";
import { OnePasswordInvitationForm } from "@/features/auth/one-password-invitation-form";
import { OnePasswordLoginForm } from "@/features/auth/one-password-login-form";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ prefetch: vi.fn(), replace: vi.fn() }),
}));

// Dialogs render into the document's body, which the server does not have.
vi.mock("@/components/ui/dialog", () => {
  const Part = ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  );
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogContent: Part,
    DialogDescription: Part,
    DialogFooter: Part,
    DialogHeader: Part,
    DialogTitle: Part,
  };
});

function loginMarkup(
  props: Partial<Parameters<typeof OnePasswordLoginForm>[0]> = {},
): string {
  return renderToStaticMarkup(
    <OnePasswordLoginForm
      backendUnavailable={false}
      initialInvalidCredentials={false}
      {...props}
    />,
  );
}

const submitButtons = (markup: string) =>
  markup.match(/<button[^>]*type="submit"[^>]*>/g) ?? [];

describe("forms with a password in the server's HTML", () => {
  it.each([
    ["sign-in", () => loginMarkup()],
    [
      "invitation",
      () =>
        renderToStaticMarkup(
          <OnePasswordInvitationForm token="token" username="ada" />,
        ),
    ],
  ])("cannot submit the %s form yet and would post it", (_name, render) => {
    const markup = render();
    expect(markup.match(/<form[^>]*>/g)).toEqual([
      expect.stringContaining('method="post"'),
    ]);
    expect(submitButtons(markup)).toEqual([
      expect.stringMatching(/ disabled=""/),
    ]);
  });

  it("shows a waiting button as ready and an unusable one as disabled", () => {
    const [waiting] = submitButtons(loginMarkup());
    expect(waiting).toContain("disabled:opacity-100");
    expect(waiting).not.toContain("disabled:opacity-50");

    const [unusable] = submitButtons(loginMarkup({ backendUnavailable: true }));
    expect(unusable).toContain("disabled:opacity-50");
    expect(unusable).not.toContain("disabled:opacity-100");
    expect(
      renderToStaticMarkup(<HydratedSubmitButton disabled />),
    ).not.toContain("disabled:opacity-100");
  });

  it("posts every form in a file that has a password field", () => {
    const root = resolve(import.meta.dirname, "../..");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".tsx") && !file.includes(".test."))
      .map((file) => ({ file, source: readFileSync(join(root, file), "utf8") }))
      .filter(({ source }) =>
        /type="password"|autoComplete="current-password"/.test(source),
      );
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const { file, source } of files) {
      const forms = source.match(/<form\b/g)?.length;
      expect(source.match(/method="post"/g)?.length, file).toBe(forms);
      expect(source, file).toContain("<HydratedSubmitButton");
    }
  });
});

describe("signing in with an older account", () => {
  it("is offered only after an attempt in this form", () => {
    expect(loginMarkup()).not.toContain("older account");
    expect(loginMarkup({ initialInvalidCredentials: true })).not.toContain(
      "older account",
    );
  });

  it("names the account and starts on cancel", () => {
    const render = (open: boolean) =>
      renderToStaticMarkup(
        <OlderAccountDialog
          open={open}
          username="ada"
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
        />,
      );
    expect(render(false)).toBe("");
    const markup = render(true);
    expect(markup).toContain("your password is sent to the server once");
    expect(markup).toContain(">ada</span>");
    const [cancel, confirm] = markup.split("<button").slice(1);
    expect(cancel).toContain("autofocus");
    expect(cancel).toContain("Cancel");
    expect(confirm).not.toContain("autofocus");
    expect(confirm).toContain("Send password and sign in");
  });

  it("is the only sign-in that sends a password", () => {
    const root = resolve(import.meta.dirname, "../..");
    const senders = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."))
      .filter((file) =>
        /legacyPassword: |api\/profile\/password/.test(
          readFileSync(join(root, file), "utf8"),
        ),
      );
    expect(senders).toEqual(["features/auth/sign-in.ts"]);
  });
});
