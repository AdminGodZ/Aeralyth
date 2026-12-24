import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const sourceRoot = resolve(import.meta.dirname, "../..");

describe("upload panel", () => {
  it("has one way to upload, which encrypts first", () => {
    const panel = readFileSync(
      resolve(import.meta.dirname, "upload-panel.tsx"),
      "utf8",
    );
    expect(panel).toContain("await uploadEncryptedSelections({");
    expect(panel).not.toMatch(/fetch\(|XMLHttpRequest|e2eeMode/u);
  });

  it("leaves no caller of the plaintext upload routes in the browser", () => {
    for (const entry of readdirSync(sourceRoot, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !/(?<!\.test)\.tsx?$/u.test(entry.name)) continue;
      const path = resolve(entry.parentPath, entry.name);
      const source = readFileSync(path, "utf8");
      expect(source, path).not.toMatch(
        /\/api\/files\/(?:uploads|folder-manifests)/u,
      );
    }
  });
});
