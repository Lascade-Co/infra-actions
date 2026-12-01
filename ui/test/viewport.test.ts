import { describe, expect, it } from "vitest";
import { fitView, toWorld, zoomAt, type View } from "../src/map/viewport";

describe("viewport", () => {
  it("zoomAt keeps the point under the pointer fixed", () => {
    const v: View = { x: 30, y: -20, k: 0.8 };
    const before = toWorld(v, 200, 150);
    const after = zoomAt(v, 1.7, 200, 150);
    expect(after.k).toBeCloseTo(1.36);
    const w = toWorld(after, 200, 150);
    expect(w.x).toBeCloseTo(before.x);
    expect(w.y).toBeCloseTo(before.y);
  });

  it("zoomAt clamps the scale", () => {
    expect(zoomAt({ x: 0, y: 0, k: 3 }, 10, 0, 0).k).toBe(4);
    expect(zoomAt({ x: 0, y: 0, k: 0.1 }, 0.01, 0, 0).k).toBe(0.08);
  });

  it("fitView centres the bounds in the area, capped at maxK", () => {
    const area = { x: 0, y: 0, w: 1000, h: 600 };
    const v = fitView({ x0: 0, y0: 0, x1: 100, y1: 50 }, area, 1.6)!;
    expect(v.k).toBe(1.6);
    const c = toWorld(v, 500, 300);
    expect(c.x).toBeCloseTo(50);
    expect(c.y).toBeCloseTo(25);
    const big = fitView({ x0: 0, y0: 0, x1: 2000, y1: 400 }, area, 1.6)!;
    expect(big.k).toBeCloseTo((1000 - 80) / 2000);
  });

  it("fitView gives null for empty bounds or no room", () => {
    expect(fitView({ x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }, { x: 0, y: 0, w: 800, h: 600 }, 1)).toBeNull();
    expect(fitView({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x: 0, y: 0, w: 0, h: 0 }, 1)).toBeNull();
  });
});
