import { describe, expect, it } from "vitest";
import { contains, fitView, intersects, span, toDiagram, toScreen, zoomAt } from "./geometry";

describe("geometry", () => {
  it("spans rectangles from any corner", () => {
    expect(span(10, 10, 0, 5)).toEqual([0, 5, 10, 5]);
  });

  it("tests overlap and containment", () => {
    expect(intersects([0, 0, 10, 10], [5, 5, 10, 10])).toBe(true);
    expect(intersects([0, 0, 10, 10], [10, 0, 5, 5])).toBe(false);
    expect(contains([0, 0, 10, 10], [1, 1, 2, 2])).toBe(true);
    expect(contains([0, 0, 10, 10], [9, 9, 2, 2])).toBe(false);
  });

  it("converts between screen and diagram coordinates", () => {
    const v = { scale: 2, tx: 10, ty: 20 };
    expect(toScreen(v, [0, 0, 5, 5])).toEqual([20, 40, 10, 10]);
    expect(toDiagram(v, 20, 40)).toEqual([0, 0]);
  });

  it("zooms around the pointer", () => {
    const v = { scale: 1, tx: 0, ty: 0 };
    const z = zoomAt(v, 2, 100, 50);
    expect(z.scale).toBe(2);
    expect(toDiagram(z, 100, 50)).toEqual([100, 50]);
    expect(zoomAt(v, 1000, 0, 0).scale).toBe(8);
  });

  it("fits and centres a diagram, never enlarging past 100 %", () => {
    const v = fitView([100, 100, 200, 100], 800, 600);
    expect(v.scale).toBe(1);
    expect(toScreen(v, [100, 100, 200, 100])).toEqual([300, 250, 200, 100]);
    expect(fitView([0, 0, 2000, 100], 1040, 600).scale).toBeCloseTo(0.48);
  });
});
