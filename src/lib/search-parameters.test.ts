import { expect, it } from "vitest";

import { parameterReader } from "@/lib/search-parameters";

it("reads the first of several values", () => {
  const parameter = parameterReader({ a: " one ", b: ["two", "three"], c: [] });
  expect(["a", "b", "c", "d"].map(parameter)).toEqual([
    "one",
    "two",
    undefined,
    undefined,
  ]);
  expect(parameterReader()("a")).toBeUndefined();
});
