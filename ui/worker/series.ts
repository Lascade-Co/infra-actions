import type { Series } from "../src/live/types";

export interface Window {
  start: number;
  end: number;
  step: number;
}

/** Whole steps, ending early enough that the last one is complete: traffic is recorded two to three minutes late. */
export function windowFor(range: { ms: number; step: number }, now: number, lag = 180_000): Window {
  const end = Math.floor((now - lag) / range.step) * range.step;
  return { start: end - range.ms, end, step: range.step };
}

/** Points into evenly spaced buckets; points of one bucket go through `join`. Buckets with none are null. */
export function toSeries(points: Iterable<readonly [at: number, value: number]>, w: Window, join: (values: number[]) => number): Series {
  const n = Math.max(0, Math.round((w.end - w.start) / w.step));
  const buckets: number[][] = Array.from({ length: n }, () => []);
  for (const [at, value] of points) if (Number.isFinite(value)) buckets[Math.floor((at - w.start) / w.step)]?.push(value);
  return { start: w.start, step: w.step, values: buckets.map((b) => (b.length ? round(join(b)) : null)) };
}

export const sum = (v: number[]): number => v.reduce((a, b) => a + b, 0);
export const mean = (v: number[]): number => sum(v) / v.length;
/** Three decimals are more than any chart shows, and keep the answers small. */
export const round = (n: number): number => Math.round(n * 1000) / 1000;

export const map = (s: Series, f: (v: number) => number): Series => ({ ...s, values: s.values.map((v) => (v === null ? null : round(f(v)))) });

/** `count` values over the same time, each the mean of its slice: enough for a sparkline. */
export function shrink(values: Array<number | null>, count: number): Array<number | null> {
  if (values.length <= count) return values;
  return Array.from({ length: count }, (_, i) => {
    const slice = values.slice(Math.floor((i * values.length) / count), Math.floor(((i + 1) * values.length) / count)).filter((v) => v !== null);
    return slice.length ? round(mean(slice)) : null;
  });
}
