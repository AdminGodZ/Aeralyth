import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  ADMIN_REFUSALS,
  adminRefusal,
} from "@/features/dashboard/admin-outcomes";

describe("adminRefusal", () => {
  it("explains a refused change and stays quiet otherwise", () => {
    expect(adminRefusal("?user=user-exists")).toBe(
      ADMIN_REFUSALS["user-exists"],
    );
    expect(adminRefusal("?invite=invite-exists")).toBe(
      ADMIN_REFUSALS["invite-exists"],
    );
    for (const search of [
      "",
      "?user=updated",
      "?invite=created",
      "?user=toString",
      "?q=user-exists",
    ]) {
      expect(adminRefusal(search)).toBeNull();
    }
  });

  it("knows every refusal the API answers with", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../../../backend/src/routes/admin.rs"),
      "utf8",
    ).split("#[cfg(test)]")[0];
    const outcomes = new Set(
      [...source.matchAll(/"\/users\?(?:user|invite)=([a-z-]+)/g)].map(
        ([, outcome]) => outcome,
      ),
    );
    for (const done of ["created", "updated", "deleted", "revoked"])
      outcomes.delete(done);
    expect([...outcomes].sort()).toEqual(Object.keys(ADMIN_REFUSALS).sort());
  });
});
