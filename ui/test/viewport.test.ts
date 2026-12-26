import { describe, expect, it } from "vitest";
import { fitView, reveal, zoomAt, type View } from "../src/map/viewport";

const toWorld = (v: View, x: number, y: number) => ({ x: (x - v.x) / v.k, y: (y - v.y) / v.k });
const area = { x: 0, y: 0, w: 1000, h: 600 };

describe("viewport", () => {
  it("zoomAt keeps the point under the pointer fixed", () => {
    const v: View = { x: 30, y: -20, k: 0.8 };
    const after = zoomAt(v, 1.7, 200, 150);
    expect(after.k).toBeCloseTo(1.36);
    expect(toWorld(after, 200, 150).x).toBeCloseTo(toWorld(v, 200, 150).x);
    expect(toWorld(after, 200, 150).y).toBeCloseTo(toWorld(v, 200, 150).y);
  });
  it("zoomAt clamps the scale", () => {
    expect(zoomAt({ x: 0, y: 0, k: 3 }, 10, 0, 0).k).toBe(4);
    expect(zoomAt({ x: 0, y: 0, k: 0.1 }, 0.01, 0, 0).k).toBe(0.08);
  });
  it("fitView centres the box in the area, capped at maxK, and needs room", () => {
    const v = fitView({ x: 0, y: 0, w: 100, h: 50 }, area, 1.6)!;
    expect(v.k).toBe(1.6);
    expect(toWorld(v, 500, 300)).toEqual({ x: 50, y: 25 });
    expect(fitView({ x: 0, y: 0, w: 2000, h: 400 }, area, 1.6, 40)!.k).toBeCloseTo(920 / 2000);
    expect(fitView({ x: 0, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 0, h: 0 }, 1)).toBeNull();
  });
  it("reveal moves only for a box that is out of view", () => {
    const v: View = { x: 0, y: 0, k: 1 };
    expect(reveal(v, { x: 10, y: 10, w: 50, h: 20 }, area)).toBe(v);
    expect(toWorld(reveal(v, { x: 10, y: 900, w: 50, h: 20 }, area), 500, 300)).toEqual({ x: 35, y: 910 });
  });
});
