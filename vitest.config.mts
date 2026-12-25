import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": path.join(root, "src"),
    },
  },
  test: {
    environment: "node",
    // Many tests derive keys with the real Argon2id cost, which takes several
    // seconds each on a slow or busy machine. The default of 5 s is too short.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
