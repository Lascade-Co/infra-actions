// Pan and zoom maths for the map: a view maps world (x, y) to screen (x * k + view.x, y * k + view.y).

export interface View {
  x: number;
  y: number;
  k: number;
}
/** A rectangle, in the world or on the screen relative to the map's top-left. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const MIN_K = 0.08;
export const MAX_K = 4;

/** Zoom by factor f, keeping the screen point (cx, cy) over the same world point. */
export function zoomAt(v: View, f: number, cx: number, cy: number): View {
  const k = Math.max(MIN_K, Math.min(MAX_K, v.k * f));
  return { k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k };
}

/** The view that centres b in the area with `pad` around it, no closer than maxK; null when there is no room. */
export function fitView(b: Box, a: Box, maxK: number, pad = 24): View | null {
  if (a.w - pad * 2 <= 0 || a.h - pad * 2 <= 0) return null;
  const k = Math.max(MIN_K, Math.min(maxK, (a.w - pad * 2) / (b.w || 1), (a.h - pad * 2) / (b.h || 1)));
  return { k, x: a.x + a.w / 2 - (b.x + b.w / 2) * k, y: a.y + a.h / 2 - (b.y + b.h / 2) * k };
}

/** The same view when b is all inside the area; otherwise moved, at the same scale, so that b is in its middle. */
export function reveal(v: View, b: Box, a: Box): View {
  const x = b.x * v.k + v.x, y = b.y * v.k + v.y;
  if (x >= a.x && y >= a.y && x + b.w * v.k <= a.x + a.w && y + b.h * v.k <= a.y + a.h) return v;
  return { k: v.k, x: a.x + a.w / 2 - (b.x + b.w / 2) * v.k, y: a.y + a.h / 2 - (b.y + b.h / 2) * v.k };
}

/** Ease-out-cubic step from one view to another, t in [0, 1]. */
export function between(from: View, to: View, t: number): View {
  const e = 1 - Math.pow(1 - t, 3);
  return { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k: from.k + (to.k - from.k) * e };
}
