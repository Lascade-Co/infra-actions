import type { Series } from "./types";

/** 7,999 · 72 · 3.4 · 0 */
export function amount(n: number): string {
  if (n >= 100) return Math.round(n).toLocaleString("en");
  return String(n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);
}
/** For an axis: 12k · 1.5k · 40 · 0.5 */
export function short(n: number): string {
  if (n >= 1e6) return `${trim(n / 1e6)}M`;
  if (n >= 1000) return `${trim(n / 1000)}k`;
  return trim(n);
}
const trim = (n: number): string => String(n >= 100 ? Math.round(n) : Number(n.toPrecision(2)));

/** 8.0 s · 155 ms */
export const took = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s` : `${amount(ms)} ms`);
export const percent = (share: number): string => (share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`);

/** The viewer's own time zone. */
export function clock(ms: number, withDay = false): string {
  const d = new Date(ms);
  const t = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return withDay ? `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${t}` : t;
}
export const when = (iso: string, now = Date.now()): string => {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? iso : clock(at, now - at > 12 * 3_600_000);
};

/** The smallest of 1, 2, 4, 5, 10 x 10^n that holds `max`. */
export function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 4, 5, 10].find((k) => k * p >= max) ?? 10) * p;
}

export function lastValue(s: Series): number | null {
  for (let i = s.values.length - 1; i >= 0; i--) if (s.values[i] !== null) return s.values[i]!;
  return null;
}

/** SVG path of a series in a 100 by 100 box. A gap in the data is a gap in the line. */
export function linePath(values: ReadonlyArray<number | null>, max: number): string {
  let d = "", pen = false;
  const x = (i: number) => (values.length > 1 ? (i / (values.length - 1)) * 100 : 50);
  values.forEach((v, i) => {
    if (v === null) pen = false;
    else {
      const alone = !pen && (values[i + 1] ?? null) === null;
      d += `${pen ? "L" : "M"}${x(i).toFixed(2)} ${(100 - (Math.min(v, max) / max) * 100).toFixed(2)}`;
      // A single point between gaps still has to show.
      if (alone) d += "h0.01";
      pen = true;
    }
  });
  return d;
}
/** The same, closed down to the baseline, one shape per unbroken run. */
export function areaPath(values: ReadonlyArray<number | null>, max: number): string {
  return linePath(values, max).split("M").filter(Boolean).map((run) => {
    const xs = run.split("L").map((p) => p.split(" ")[0]);
    return run.includes("L") ? `M${xs[0]} 100L${run}L${xs.at(-1)} 100Z` : "";
  }).join("");
}
