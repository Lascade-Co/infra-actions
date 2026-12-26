// The network map: which way requests go, how many, and where they fail. Connections come from the files; line
// thickness and colour from live traffic.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { builtConfig, data } from "../data";
import { NOT_MONITORED, serviceHealth, workerHealth } from "../live/health";
import { amount } from "../live/format";
import { Chart, RangePicker, ToneIcon } from "../live/ui";
import type { Overview, Range, Traffic, WorkerStats, WorkerSummary } from "../live/types";
import { dataOf, panel, pick, useLive, usePanel } from "../live/use";
import { buildMap } from "../model/graph";
import { serviceOf, servicesOf } from "../model/services";
import { shortName } from "../names";
import { toHash } from "../route";
import { buildTopology, CLOUDFLARE, pathOf, thickness, VISITORS, type Measured, type TopoEdge, type Topology, type TopoNode } from "./topology";
import { between, fitView, reveal, zoomAt, type Box, type View } from "./viewport";

const tone = (e: TopoEdge): string => (e.kind !== "traffic" ? e.kind : e.rate === null ? "unmeasured" : e.health.tone);

/** Below this width the panel is a sheet along the bottom (live.css). */
const NARROW = 720;

const exact = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: n < 10 ? 2 : 0 });

export function MapPage({ focus, range, onRange, onSelect }: { focus?: string; range: Range; onRange(r: Range): void; onSelect(id: string | null): void }) {
  const config = builtConfig();
  const [privateOn, setPrivate] = useState(true);
  const [directOn, setDirect] = useState(true);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  const overview = useLive<Overview>("/api/overview?range=1h");
  const workers = usePanel<WorkerSummary[]>("/api/workers");
  const o = dataOf(overview);
  const w = dataOf(workers);

  const model = useMemo(() => (config ? buildMap(config, data.snapshot) : null), [config]);
  const services = useMemo(() => (config ? servicesOf(config) : []), [config]);
  const topo = useMemo(() => {
    if (!config || !model) return null;
    const traffic = o?.traffic.ok ? o.traffic.data.services : undefined;
    const incidents = o?.incidents.ok ? o.incidents.data.open : [];
    const logs = o?.logs.ok ? o.logs.data : {};
    const workerNames = new Set(config.workers.map((x) => x.file.name));
    const measure = (name: string): Measured => {
      const troubles = incidents.filter((i) => i.service === name);
      if (workerNames.has(name)) {
        const s = w?.find((x) => x.name === name);
        return { rate: s?.perMinute ?? traffic?.find((x) => x.name === name)?.perMinute ?? null, health: workerHealth(s, troubles) };
      }
      const service = serviceOf(services, name);
      if (!service) return { rate: null, health: NOT_MONITORED };
      // A linked droplet's own health isn't told apart from its service's.
      if (service.name !== name) return { rate: null, health: { tone: "off", text: `Monitored with ${shortName(service.name, config.account)}` } };
      const s = traffic?.find((x) => x.name === name);
      return { rate: s?.perMinute ?? null, health: serviceHealth(s, troubles, logs[name]) };
    };
    return buildTopology({ model, account: config.account, workers: config.workers, measure, open });
  }, [config, model, services, o, w, open]);

  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const anim = useRef(0);
  /** The connection whose value is shown: the one under the mouse, or the one last clicked. */
  const [tip, setTip] = useState<(Spot & { id: string; pinned: boolean }) | null>(null);
  const spot = (ev: MouseEvent): Spot => {
    const r = stage.current!.getBoundingClientRect(), v = view.current, [x, y] = [ev.clientX - r.left, ev.clientY - r.top];
    return { x: (x - v.x) / v.k, y: (y - v.y) / v.k, left: x > r.width - 280, up: y > r.height - 130 };
  };

  // The view is set on the element itself: a render for every frame of a pan would be slow.
  const setView = (v: View) => {
    view.current = v;
    const s = canvas.current;
    if (!s) return;
    s.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`;
    s.style.setProperty("--k", String(v.k));
  };
  const moveTo = (to: View | null) => {
    cancelAnimationFrame(anim.current);
    if (!to || to === view.current) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return setView(to);
    const from = view.current, t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - t0) / 420));
      setView(between(from, to, t));
      if (t < 1) anim.current = requestAnimationFrame(step);
    };
    anim.current = requestAnimationFrame(step);
  };
  const zoomBy = (f: number, x: number, y: number) => {
    cancelAnimationFrame(anim.current);
    setView(zoomAt(view.current, f, x, y));
  };
  /** The part of the map that the selected box's panel leaves free. */
  const area = (): Box => {
    const { clientWidth: w, clientHeight: h } = stage.current!;
    if (focus === undefined) return { x: 0, y: 0, w, h };
    return w < NARROW ? { x: 0, y: 0, w, h: h / 2 } : { x: 0, y: 0, w: w - 352, h };
  };
  const named = (): TopoNode | undefined => (focus === undefined ? undefined : (topo?.nodes.get(focus) ?? topo?.nodes.get(`worker:${focus}`)));

  // Start as wide as the screen, with what the address names, or the way in, in view.
  const started = useRef(false);
  useLayoutEffect(() => {
    const s = stage.current;
    // Live numbers reorder the rows: what the address names is brought back into view once.
    if (!s || !topo || (o && focus === undefined && started.current)) return;
    started.current = true;
    const { clientWidth: w, clientHeight: h } = s;
    const k = w < NARROW ? 1 : Math.min(1.5, Math.max(0.8, w / topo.w));
    const n = named() ?? topo.nodes.get(VISITORS);
    const x = Math.max(0, (w - topo.w * k) / 2);
    setView(n ? { k, x: (n.x + n.w) * k > w ? w / 3 - n.x * k : x, y: (n.y + n.h) * k > h || w < NARROW ? Math.min(48, h / 3) - n.y * k : 0 } : { k, x, y: 0 });
  }, [!!o]);
  // A box picked from the panel's lists can be out of view.
  useLayoutEffect(() => {
    const n = named();
    if (started.current && stage.current && n) moveTo(reveal(view.current, n, area()));
  }, [focus]);
  useEffect(() => () => cancelAnimationFrame(anim.current), []);

  // Trackpad and wheel: scroll or pinch to zoom where the pointer is.
  const loaded = topo !== null;
  useEffect(() => {
    const s = stage.current;
    if (!s) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const r = s.getBoundingClientRect();
      const lines = ev.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      zoomBy(Math.exp(-ev.deltaY * lines * (ev.ctrlKey ? 0.01 : 0.0018)), ev.clientX - r.left, ev.clientY - r.top);
    };
    s.addEventListener("wheel", onWheel, { passive: false });
    return () => s.removeEventListener("wheel", onWheel);
  }, [loaded]);

  // Drag anywhere to pan; two fingers on a touch screen pan and zoom.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const moved = useRef(false);
  const onPointerDown = (ev: PointerEvent) => {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    if (!pointers.current.size) moved.current = false;
    pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    cancelAnimationFrame(anim.current);
  };
  const onPointerMove = (ev: PointerEvent) => {
    const all = pointers.current, was = all.get(ev.pointerId), s = stage.current!;
    if (!was) return;
    // Released outside the window, before the drag had begun.
    if (ev.pointerType === "mouse" && !(ev.buttons & 1)) return onPointerEnd(ev);
    // Nothing is captured until it moves, so that a click still reaches the box or connection under it.
    if (!moved.current && Math.hypot(ev.clientX - was.x, ev.clientY - was.y) < 5) return;
    moved.current = true;
    s.setPointerCapture(ev.pointerId);
    s.classList.add("dragging");
    const other = [...all].find(([id]) => id !== ev.pointerId)?.[1];
    const now = { x: ev.clientX, y: ev.clientY };
    all.set(ev.pointerId, now);
    const v = view.current;
    if (!other) return setView({ ...v, x: v.x + now.x - was.x, y: v.y + now.y - was.y });
    const r = s.getBoundingClientRect();
    const f = Math.hypot(now.x - other.x, now.y - other.y) / (Math.hypot(was.x - other.x, was.y - other.y) || 1);
    const [dx, dy] = [(now.x - was.x) / 2, (now.y - was.y) / 2];
    setView(zoomAt({ ...v, x: v.x + dx, y: v.y + dy }, f || 1, (now.x + other.x) / 2 - r.left, (now.y + other.y) / 2 - r.top));
  };
  const onPointerEnd = (ev: PointerEvent) => {
    pointers.current.delete(ev.pointerId);
    if (!pointers.current.size) stage.current?.classList.remove("dragging");
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const step = ({ ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] } as Record<string, [number, number]>)[ev.key];
    if (step) {
      ev.preventDefault();
      cancelAnimationFrame(anim.current);
      setView({ ...view.current, x: view.current.x + step[0], y: view.current.y + step[1] });
    } else if (ev.key === "Escape") {
      setTip(null);
      if (focus !== undefined) onSelect(null);
    }
  };

  if (!config || !model || !topo) return <p class="map-error">The infra files don't load, so there is no map. Open a file to see what is wrong.</p>;

  const id = focus === undefined ? null : topo.nodes.has(focus) ? focus : topo.nodes.has(`worker:${focus}`) ? `worker:${focus}` : ([...topo.nodes.values()].find((n) => n.members?.includes(focus))?.id ?? null);
  const selected = id === null ? null : topo.nodes.get(id)!;
  const shown = (e: TopoEdge) => e.kind === "traffic" || (e.kind === "private" ? privateOn : directOn);
  const lit = id === null ? null : pathOf(topo, id, shown);
  const press = (n: TopoNode) => {
    if (n.kind === "group") {
      const next = new Set(open);
      if (!next.delete(n.id)) next.add(n.id);
      setOpen(next);
    } else onSelect(n.id === id ? null : n.id);
  };
  // Drawn in this order, so that trouble is never hidden under a healthy line.
  const order = ["direct", "private", "unmeasured", "off", "ok", "warn", "bad"];
  const edges = topo.edges.filter(shown).sort((a, b) => order.indexOf(tone(a)) - order.indexOf(tone(b)));
  const tipped = edges.find((e) => e.id === tip?.id);

  return (
    <div class="map-page">
      <h1 class="sr">Map</h1>
      {overview.state === "off" || overview.state === "failed" ? <p class="notice">{overview.message} The map shows connections only.</p> : null}
      {o && !o.traffic.ok ? <p class="notice">{o.traffic.message} The map shows connections only.</p> : null}
      <div class={`map-split${selected ? " picked" : ""}`}>
        <div
          class="map-stage"
          ref={stage}
          tabIndex={0}
          role="region"
          aria-label="Network map"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onKeyDown={onKeyDown}
          // The browser scrolls a focused box into view; the map moves instead.
          onScroll={(ev) => ev.currentTarget.scrollTo(0, 0)}
          onClickCapture={(ev) => {
            if (moved.current && ev.detail) ev.stopPropagation();
          }}
          onClick={(ev) => {
            if (!(ev.target as Element).closest(".link-hit, button")) setTip(null);
          }}
        >
          <div class="map-canvas" ref={canvas} style={{ width: `${topo.w}px`, height: `${topo.h}px` }}>
            {topo.frames.map((f) => (
              <div key={f.title} class="map-frame" style={{ left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` }}>
                <b>{f.title}</b> {f.note}
              </div>
            ))}
            <svg width={topo.w} height={topo.h} viewBox={`0 0 ${topo.w} ${topo.h}`} aria-hidden="true">
              {edges.map((e) => (
                <path key={e.id} class={`link ${tone(e)}${lit ? (lit.edges.has(e.id) ? " lit" : " dim") : ""}${tip?.id === e.id ? " on" : ""}`} d={e.d} stroke-width={e.kind === "traffic" ? thickness(e.rate) : 1.5} />
              ))}
              {edges.map((e) => (
                <path
                  key={`hit ${e.id}`}
                  class="link-hit"
                  d={e.d}
                  stroke-width={Math.max(14, thickness(e.kind === "traffic" ? e.rate : null))}
                  onPointerMove={(ev) => ev.pointerType === "mouse" && !tip?.pinned && setTip({ id: e.id, pinned: false, ...spot(ev) })}
                  onPointerLeave={() => setTip((t) => (t?.pinned ? t : null))}
                  onClick={(ev) => setTip(tip?.pinned && tip.id === e.id ? null : { id: e.id, pinned: true, ...spot(ev) })}
                />
              ))}
            </svg>
            {[...topo.nodes.values()].map((n) => {
              const big = n.h > 40;
              return (
                <button
                  key={n.id}
                  type="button"
                  class={`map-node ${n.kind}${big ? " big" : ""}${lit && !lit.nodes.has(n.id) ? " dim" : ""}`}
                  style={{ left: `${n.x}px`, top: `${n.y}px`, width: `${n.w}px`, height: `${n.h}px` }}
                  title={n.kind === "droplet" ? n.id : undefined}
                  aria-pressed={n.kind === "group" ? undefined : n.id === id}
                  aria-expanded={n.kind === "group" ? open.has(n.id) : undefined}
                  onClick={() => press(n)}
                  onFocus={(ev) => ev.currentTarget.matches(":focus-visible") && moveTo(reveal(view.current, n, area()))}
                >
                  {big || n.kind === "group" ? null : <ToneIcon tone={n.health.tone} />}
                  <b>{n.label}</b>
                  {n.kind === "group" ? <span>{open.has(n.id) ? "Fold" : "Show"}</span> : n.rate !== null ? <span>{amount(n.rate)}/min</span> : null}
                  {big && n.note ? <span>{n.note}</span> : null}
                </button>
              );
            })}
            {tip && tipped ? <LinkTip edge={tipped} topology={topo} at={tip} /> : null}
          </div>
        </div>
        <div class="map-tools">
          <label><input type="checkbox" role="switch" checked={privateOn} onChange={() => setPrivate(!privateOn)} /> Private links</label>
          <label><input type="checkbox" role="switch" checked={directOn} onChange={() => setDirect(!directOn)} /> Direct links</label>
        </div>
        <div class="map-zoom">
          <button type="button" class="btn" aria-label="Zoom in" onClick={() => zoomBy(1.25, stage.current!.clientWidth / 2, stage.current!.clientHeight / 2)}>+</button>
          <button type="button" class="btn" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.25, stage.current!.clientWidth / 2, stage.current!.clientHeight / 2)}>−</button>
          <button type="button" class="btn" title="Show the whole map" onClick={() => moveTo(fitView({ x: 0, y: 0, w: topo.w, h: topo.h }, area(), 1.2))}>Fit</button>
        </div>
        {selected ? <Side node={selected} topology={topo} shown={shown} range={range} onRange={onRange} onSelect={onSelect} overview={overview} /> : null}
      </div>
    </div>
  );
}

/** A point on the map, in the map's own units. */
interface Spot {
  x: number;
  y: number;
  /** Near the right or bottom edge: the box goes to the other side. */
  left: boolean;
  up: boolean;
}

function LinkTip({ edge, topology, at }: { edge: TopoEdge; topology: Topology; at: Spot }) {
  const name = (id: string) => topology.nodes.get(id)!.label;
  return (
    <div class={`map-tip${at.left ? " left" : ""}${at.up ? " up" : ""}`} style={{ left: `${at.x}px`, top: `${at.y}px` }} role="status">
      <span>{name(edge.from)} → {name(edge.to)}</span>
      {edge.kind === "traffic" ? (
        <>
          <b>{edge.rate === null ? "Requests not measured" : `${exact(edge.rate)} requests a minute`}</b>
          {edge.rate === null ? null : <span><ToneIcon tone={edge.health.tone} /> {edge.health.text}</span>}
        </>
      ) : (
        <>
          <b>{edge.how}</b>
          <span>{edge.kind === "private" ? "Private link" : "Direct, past Cloudflare"}. Requests not measured.</span>
        </>
      )}
    </div>
  );
}

function Side({ node, topology, shown, range, onRange, onSelect, overview }: {
  node: TopoNode;
  topology: ReturnType<typeof buildTopology>;
  shown(e: TopoEdge): boolean;
  range: Range;
  onRange(r: Range): void;
  onSelect(id: string | null): void;
  overview: ReturnType<typeof useLive<Overview>>;
}) {
  const name = node.kind === "worker" ? node.label : node.id;
  const everything = node.id === CLOUDFLARE || node.id === VISITORS;
  const droplet = usePanel<Traffic>(node.kind === "droplet" && node.rate !== null ? `/api/traffic?name=${encodeURIComponent(name!)}&range=${range}` : null);
  const worker = usePanel<WorkerStats>(node.kind === "worker" ? `/api/worker?name=${encodeURIComponent(name!)}&range=${range}` : null);
  const all = useLive<Overview>(everything ? `/api/overview?range=${range}` : null);
  const live = everything ? pick(panel(pick(all, (x) => x.traffic)), (x) => x.requests) : node.kind === "worker" ? pick(worker, (x) => x.requests) : pick(droplet, (x) => x.requests);
  const charted = everything ? overview.state === "ready" : node.kind === "worker" || (node.kind === "droplet" && node.rate !== null);

  const list = (title: string, mine: "from" | "to", other: "from" | "to") => {
    const rows = topology.edges.filter((e) => e[mine] === node.id && shown(e)).sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
    if (!rows.length) return null;
    return (
      <div>
        <h3>{title}</h3>
        <ul class="map-links">
          {rows.map((e) => {
            const n = topology.nodes.get(e[other])!;
            return (
              <li key={e.id}>
                {n.kind === "group" ? <span>{n.label}</span> : <button type="button" onClick={() => onSelect(n.id)}>{n.label}</button>}
                <span>{e.kind === "traffic" ? (e.rate === null ? "not measured" : `${amount(e.rate)}/min`) : e.how}</span>
              </li>
            );
          })}
        </ul>
      </div>
    );
  };
  return (
    <aside class="card map-side" aria-label="Selected">
      <div>
        <h2>{node.label}</h2>
        <p class="quiet">
          {node.place}. {node.kind === "outside" ? "Reach these droplets by their public address." : `${node.health.text}.`}
        </p>
      </div>
      {charted ? (
        <>
          <RangePicker value={range} onPick={onRange} />
          <Chart title="Requests per minute" lines={[{ name: "Requests", series: dataOf(live) }]} live={live} height={80} />
        </>
      ) : null}
      {node.kind === "outside" ? <ul class="names">{node.members!.map((m) => <li key={m} class="mono">{m}</li>)}</ul> : null}
      {list("Gets traffic from", "to", "from")}
      {list("Sends to", "from", "to")}
      {node.kind === "droplet" || node.kind === "worker" ? (
        <a class="btn primary" href={toHash({ view: node.kind, name: name! })}>
          Open details
        </a>
      ) : null}
      <button type="button" class="btn" onClick={() => onSelect(null)}>
        Close
      </button>
    </aside>
  );
}
