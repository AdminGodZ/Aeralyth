import { describe, expect, it } from "vitest";
import { burn } from "./led-matrix";

const COLUMNS = 9;
const ROWS = 12;

/** A repeatable stand-in for Math.random. */
function seeded() {
  let state = 7;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function litRows(heat: Float32Array) {
  return Array.from({ length: ROWS }, (_, row) =>
    heat.slice(row * COLUMNS, (row + 1) * COLUMNS).some((value) => value > 0),
  );
}

describe("the fire on the sign-in page", () => {
  it("climbs one row per step and never sinks", () => {
    const random = seeded();
    const heat = new Float32Array(COLUMNS * ROWS);
    heat.fill(1, 8 * COLUMNS, 9 * COLUMNS);
    burn(heat, COLUMNS, ROWS, random);
    const once = litRows(heat);
    expect(once[7]).toBe(true);
    expect(once[6]).toBe(false);
    expect(once.slice(9)).toEqual([false, false, false]);
    burn(heat, COLUMNS, ROWS, random);
    expect(litRows(heat)[6]).toBe(true);
  });

  it("only cools and goes out completely without fuel", () => {
    const random = seeded();
    const heat = new Float32Array(COLUMNS * ROWS).fill(1);
    let hottest = 1;
    for (let step = 0; step < 120; step += 1) {
      burn(heat, COLUMNS, ROWS, random);
      const next = Math.max(...heat);
      expect(next).toBeLessThanOrEqual(hottest);
      hottest = next;
    }
    expect(hottest).toBe(0);
  });

  it("leaves a cold wall untouched", () => {
    const heat = new Float32Array(COLUMNS * ROWS);
    burn(heat, COLUMNS, ROWS, () => 0);
    expect(heat.every((value) => value === 0)).toBe(true);
  });
});
