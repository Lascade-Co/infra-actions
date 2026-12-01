// Pan and zoom maths for the map: a view maps world (x, y) to screen (x * k + view.x, y * k + view.y).

import { NODE_H, type Layout } from "./layout";

export interface View {
  x: number;
  y: number;
  k: number;
}
export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/** A screen rectangle, relative to the map's top-left. */
export interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const MIN_K = 0.08;
export const MAX_K = 4;

export const transform = (v: View): string => `translate(${v.x},${v.y}) scale(${v.k})`;

export const toWorld = (v: View, sx: number, sy: number): { x: number; y: number } => ({ x: (sx - v.x) / v.k, y: (sy - v.y) / v.k });

/** Zoom by factor f, keeping the screen point (cx, cy) over the same world point. */
export function zoomAt(v: View, f: number, cx: number, cy: number): View {
  const k = Math.max(MIN_K, Math.min(MAX_K, v.k * f));
  return { k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k };
}

/** The view that centres b in the area with `pad` around it, no closer than maxK; null when there's nothing to fit or no room. */
export function fitView(b: Bounds, a: Area, maxK: number, pad = 40): View | null {
  const bw = b.x1 - b.x0;
  const bh = b.y1 - b.y0;
  if (!(bw >= 0 && bh >= 0) || !Number.isFinite(bw + bh)) return null;
  if (a.w - pad * 2 <= 0 || a.h - pad * 2 <= 0) return null;
  const k = Math.max(MIN_K, Math.min(maxK, (a.w - pad * 2) / (bw || 1), (a.h - pad * 2) / (bh || 1)));
  return { k, x: a.x + a.w / 2 - ((b.x0 + b.x1) / 2) * k, y: a.y + a.h / 2 - ((b.y0 + b.y1) / 2) * k };
}

/** Bounds of the named cards (positions from `pos`), or of every zone and card when names is omitted. */
export function boundsOf(l: Layout, pos: Map<string, { x: number; y: number; w: number }>, names?: Iterable<string>): Bounds {
  const b: Bounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  const take = (x0: number, y0: number, x1: number, y1: number): void => {
    b.x0 = Math.min(b.x0, x0);
    b.y0 = Math.min(b.y0, y0);
    b.x1 = Math.max(b.x1, x1);
    b.y1 = Math.max(b.y1, y1);
  };
  if (!names) for (const z of l.zones) take(z.x, z.y, z.x + z.w, z.y + z.h);
  for (const n of names ?? pos.keys()) {
    const p = pos.get(n);
    if (p) take(p.x - p.w / 2, p.y - NODE_H / 2, p.x + p.w / 2, p.y + NODE_H / 2);
  }
  return b;
}

/** Ease-out-cubic step from one view to another, t in [0, 1]. */
export function between(from: View, to: View, t: number): View {
  const e = 1 - Math.pow(1 - t, 3);
  return { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k: from.k + (to.k - from.k) * e };
}
