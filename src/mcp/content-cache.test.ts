import { describe, expect, it } from "vitest";

import { ContentCache } from "@/mcp/content-cache";

describe("ContentCache", () => {
  it("answers only for the generation it holds", () => {
    const cache = new ContentCache();
    const bytes = new Uint8Array([1, 2, 3]);
    cache.set("fil_a", "one", bytes);
    expect(cache.get("fil_a", "one")).toBe(bytes);
    expect(cache.get("fil_a", "two")).toBeNull();
    expect(cache.get("fil_a", undefined)).toBeNull();
    cache.set("fil_a", "two", bytes);
    expect(cache.get("fil_a", "one")).toBeNull();
    cache.clear();
    expect(cache.has("fil_a")).toBe(false);
  });

  it("holds small files up to a total, dropping the least recently used", () => {
    const cache = new ContentCache();
    const megabyte = () => new Uint8Array(1024 * 1024);
    cache.set("fil_large", "g", new Uint8Array(1024 * 1024 + 1));
    expect(cache.has("fil_large")).toBe(false);
    for (let index = 0; index < 32; index += 1) {
      cache.set(`fil_${index}`, "g", megabyte());
    }
    cache.get("fil_0", "g");
    cache.set("fil_new", "g", megabyte());
    expect(cache.has("fil_0")).toBe(true);
    expect(cache.has("fil_1")).toBe(false);
    expect(cache.has("fil_new")).toBe(true);
  });
});
