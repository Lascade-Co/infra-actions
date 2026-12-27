// The small pieces every live page is made of.
import type { ComponentChildren, TargetedPointerEvent } from "preact";
import { useState } from "preact/hooks";
import { amount, areaPath, clock, lastValue, linePath, niceMax, short } from "./format";
import type { Health, Tone } from "./health";
import { RANGES, type Range, type Series } from "./types";
import type { Live } from "./use";

const PATHS = {
  alert: "M8 2.2 14.5 13.5h-13ZM8 6.5v3.2M8 11.6v.1",
  ok: "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2ZM5.4 8.2l1.8 1.8 3.4-3.8",
  off: "M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2ZM5 8h6",
  out: "M6 3H3v10h10v-3M9 3h4v4M13 3 7.5 8.5",
  search: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM10.5 10.5l3 3",
  pull: "M4 1.9a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2ZM4 10.9a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2ZM12 10.9a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2ZM4 5.1v5.8M12 10.9V6.5a2 2 0 0 0-2-2H7.5",
  close: "m4 4 8 8M12 4l-8 8",
  fold: "m6 3.5 4.5 4.5L6 12.5",
  arrow: "M2 8h12M9.5 3.5 14 8l-4.5 4.5",
} as const;
export function Icon({ name, size = 16 }: { name: keyof typeof PATHS; size?: number }) {
  return (
    <svg class="icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

const TONE_ICON: Record<Tone, keyof typeof PATHS> = { bad: "alert", warn: "alert", ok: "ok", off: "off" };
export const ToneIcon = ({ tone, size = 14 }: { tone: Tone; size?: number }) => (
  <span class={`tone ${tone}`}>
    <Icon name={TONE_ICON[tone]} size={size} />
  </span>
);
export const Pill = ({ health }: { health: Health }) => (
  <span class={`pill ${health.tone}`}>
    <Icon name={TONE_ICON[health.tone]} size={14} />
    {health.text}
  </span>
);

export const Card = ({ title, side, children, class: cls = "" }: { title?: ComponentChildren; side?: ComponentChildren; children: ComponentChildren; class?: string }) => (
  <section class={`card ${cls}`}>
    {title ? (
      <div class="card-head">
        <h2>{title}</h2>
        {side}
      </div>
    ) : null}
    {children}
  </section>
);

/** A card that shows only its title, and how many things are in it, until it is opened. It starts closed each time the page opens. */
export function FoldCard({ title, count, side, children }: { title: string; count?: string; side?: ComponentChildren; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <section class={`card fold ${open ? "open" : ""}`}>
      <div class="card-head">
        <h2>
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            <Icon name="fold" />
            {title}{" "}
            {count ? <span class="count">{count}</span> : null}
          </button>
        </h2>
        {open ? side : null}
      </div>
      {open ? children : null}
    </section>
  );
}

export const OutLink = ({ href, children, button }: { href: string; children: ComponentChildren; button?: boolean }) => (
  <a class={button ? "btn" : "out-link"} href={href} target="_blank" rel="noopener noreferrer">
    {children}
    <Icon name="out" size={button ? 16 : 13} />
  </a>
);

/** Buttons of which one is on. */
export function Choice<K extends string>({ label, options, value, onPick }: { label: string; options: ReadonlyArray<readonly [K, ComponentChildren]>; value: K; onPick(k: K): void }) {
  return (
    <div class="choice" role="group" aria-label={label}>
      {options.map(([k, text]) => (
        <button key={k} type="button" aria-pressed={k === value} onClick={() => onPick(k)}>
          {text}
        </button>
      ))}
    </div>
  );
}
const RANGE_OPTIONS = (Object.keys(RANGES) as Range[]).map((r) => [r, r] as const);
export const RangePicker = ({ value, onPick }: { value: Range; onPick(r: Range): void }) => <Choice label="Time range" options={RANGE_OPTIONS} value={value} onPick={onPick} />;

/** What stands in for a panel's content until it has some. */
export function Waiting({ live, empty }: { live: Live<unknown>; empty?: string }) {
  if (live.state === "loading") return <p class="quiet wait" aria-busy="true">Loading…</p>;
  return <p class="quiet">{live.state === "ready" ? (empty ?? "Nothing to show.") : live.message}</p>;
}

export interface Line {
  name: string;
  series: Series | null | undefined;
  /** 1 blue, 2 orange, 3 violet: a colour stays with what it names. */
  color?: 1 | 2 | 3;
}

/** Lines over time on one axis, with a crosshair that follows the pointer or the arrow keys. */
export function Chart({ title, lines, live, unit = "", max: cap, height = 130, note }: { title: string; lines: Line[]; live: Live<unknown>; unit?: string; max?: number; height?: number; note?: string }) {
  const [at, setAt] = useState<number | null>(null);
  const shown = lines.filter((l): l is Line & { series: Series } => !!l.series && l.series.values.some((v) => v !== null));
  const frame = shown[0]?.series;
  if (!frame) {
    return (
      <section class="card chart">
        <div class="chart-head">
          <h3>{title}</h3>
        </div>
        <div class="chart-empty" style={{ minHeight: `${height}px` }}>
          <Waiting live={live} empty="Nothing recorded in this time." />
        </div>
      </section>
    );
  }
  const n = frame.values.length;
  const max = cap ?? niceMax(Math.max(...shown.flatMap((l) => l.series.values.map((v) => v ?? 0))));
  const long = n * frame.step >= 86_400_000;
  const i = at === null ? null : Math.min(at, n - 1);
  const read = (l: Line & { series: Series }) => {
    const v = i === null ? lastValue(l.series) : (l.series.values[i] ?? null);
    return v === null ? "no data" : `${amount(v)}${unit === "%" ? "%" : unit ? ` ${unit}` : ""}`;
  };
  const point = (ev: TargetedPointerEvent<HTMLDivElement>) => {
    const b = ev.currentTarget.getBoundingClientRect();
    setAt(Math.max(0, Math.min(n - 1, Math.round(((ev.clientX - b.left) / b.width) * (n - 1)))));
  };
  const key = (ev: KeyboardEvent) => {
    const by = ev.key === "ArrowLeft" ? -1 : ev.key === "ArrowRight" ? 1 : 0;
    if (!by) return;
    ev.preventDefault();
    setAt(Math.max(0, Math.min(n - 1, (i ?? n - 1) + by)));
  };
  const readings = shown.map((l) => `${shown.length > 1 ? `${l.name} ` : ""}${read(l)}`).join(", ");
  const axis = (v: number) => short(v) + (unit === "%" ? "%" : "");
  return (
    <section class="card chart">
      <div class="chart-head">
        <h3>{title}</h3>
        <div class="chart-key">
          {shown.map((l) =>
            shown.length > 1 ? (
              <span key={l.name}>
                <i class={`swatch c${l.color ?? 1}`} />
                {l.name} <b>{read(l)}</b>
              </span>
            ) : (
              <b key={l.name}>{read(l)}</b>
            ),
          )}
        </div>
      </div>
      <div class="chart-body" style={{ height: `${height}px` }}>
        <div
          class="chart-plot"
          tabIndex={0}
          role="img"
          aria-label={`${title}. ${i === null ? "Latest" : clock(frame.start + i * frame.step, long)}: ${readings}. Left and right arrows move through time.`}
          onPointerMove={point}
          onPointerDown={point}
          onPointerLeave={() => setAt(null)}
          onBlur={() => setAt(null)}
          onKeyDown={key}
        >
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <path class="grid" d="M0 0H100M0 50H100M0 100H100" />
            {shown.map((l) => (
              <g key={l.name} class={`c${l.color ?? 1}`}>
                {shown.length === 1 ? <path class="wash" d={areaPath(l.series.values, max)} /> : null}
                <path class="line" d={linePath(l.series.values, max)} />
              </g>
            ))}
          </svg>
          {i === null ? null : <div class="chart-cross" style={{ left: `${n > 1 ? (i / (n - 1)) * 100 : 50}%` }} />}
        </div>
        <div class="chart-axis" aria-hidden="true">
          <span>{axis(max)}</span>
          <span>{axis(max / 2)}</span>
          <span>0</span>
        </div>
      </div>
      <div class="chart-time">
        <span>{clock(frame.start, long)}</span>
        <span aria-live="off">{clock(frame.start + (i ?? n - 1) * frame.step, long)}</span>
      </div>
      {note ? <p class="quiet">{note}</p> : null}
    </section>
  );
}

export function Spark({ values }: { values: ReadonlyArray<number | null> }) {
  const max = Math.max(...values.map((v) => v ?? 0));
  if (!values.length) return null;
  return (
    <svg class="spark c1" viewBox="0 -4 100 108" preserveAspectRatio="none" aria-hidden="true">
      <path class="line" d={linePath(values, max || 1)} />
    </svg>
  );
}

export const Figure = ({ label, value, note, bad }: { label: string; value: string; note?: string; bad?: boolean }) => (
  <section class="card figure">
    <span>{label}</span>
    <b class={bad ? "bad" : ""}>{value}</b>
    <small>{note || "\u00a0"}</small>
  </section>
);
