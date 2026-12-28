import { describe, expect, it } from "vitest";
import { countLitCells, rankCells } from "./storage-matrix";

describe("storage matrix cells", () => {
  it("lights cells in proportion to the share", () => {
    expect(countLitCells(0.5, 576)).toBe(288);
    expect(countLitCells(0.029, 576)).toBe(17);
  });

  it("keeps a sliver of usage and a sliver of free space visible", () => {
    expect(countLitCells(0.00001, 576)).toBe(1);
    expect(countLitCells(0.99999, 576)).toBe(575);
  });

  it("is empty without usage and full at or past the quota", () => {
    expect(countLitCells(0, 576)).toBe(0);
    expect(countLitCells(-1, 576)).toBe(0);
    expect(countLitCells(Number.NaN, 576)).toBe(0);
    expect(countLitCells(1, 576)).toBe(576);
    expect(countLitCells(1.4, 576)).toBe(576);
    expect(countLitCells(0.5, 0)).toBe(0);
  });

  it("gives every cell one turn and fills from the left", () => {
    const columns = 72;
    const rows = 8;
    const ranks = rankCells(columns, rows);
    expect(new Set(ranks).size).toBe(columns * rows);
    expect(Math.max(...ranks)).toBe(columns * rows - 1);
    // The edge frays by a few columns and never more.
    ranks.forEach((rank, cell) => {
      const column = Math.floor(cell / rows);
      expect(Math.abs(column - rank / rows)).toBeLessThan(4);
    });
  });

  it("lights the same cells every time", () => {
    expect(rankCells(48, 8)).toEqual(rankCells(48, 8));
  });
});
