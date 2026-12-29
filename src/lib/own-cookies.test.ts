import { describe, expect, it } from "vitest";

import { ownCookies } from "@/lib/own-cookies";

const names = ["__Host-session", "sidebar"];
const read = (header: string | null) => [...ownCookies(header, names)];

describe("own cookies", () => {
  it("keeps the cookies with a use and drops the rest", () => {
    expect(read("theme=dark; __Host-session=a=b;sidebar=1; x")).toEqual([
      ["__Host-session", "a=b"],
      ["sidebar", "1"],
    ]);
    expect(read(null)).toEqual([]);
    expect(read("")).toEqual([]);
  });

  it("takes the first of a name and a name only as it was sent", () => {
    const planted = [
      "%5F%5FHost-session",
      "\u2000__Host-session",
      "\u00a0__Host-session",
      "\u0085__Host-session",
      "__host-session",
      "__Host-session ,",
    ].map((name) => `${name}=planted`);
    expect(
      read(
        [...planted, "__Host-session=real", "__Host-session=late"].join(";"),
      ),
    ).toEqual([["__Host-session", "real"]]);
  });

  it("reads a header full of cookies or blanks in no time", () => {
    const started = performance.now();
    expect(read("a=;".repeat(30_000))).toEqual([]);
    expect(read(`${" ".repeat(60_000)}x${" ".repeat(60_000)}=`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
