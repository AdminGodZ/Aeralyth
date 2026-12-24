import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { VaultProvider } from "@/features/vault/vault-provider";

describe("VaultProvider rendering", () => {
  it("renders its children while the vault is not set up", () => {
    const markup = renderToStaticMarkup(
      <VaultProvider
        csrfToken="test-csrf"
        vaultConfigured={false}
        autoLockMinutes={15}
      >
        <p>dashboard content</p>
      </VaultProvider>,
    );

    expect(markup).toContain("dashboard content");
  });
});
