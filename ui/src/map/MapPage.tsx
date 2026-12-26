// The network map: which way requests go, how many, and where they fail. Connections come from the files; line
// thickness and colour from live traffic.
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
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

const tone = (e: TopoEdge): string => (e.kind !== "traffic" ? e.kind : e.rate === null ? "unmeasured" : e.health.tone);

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
  const [scale, setScale] = useState(1);
  /** The connection whose value is shown: the one under the mouse, or the one last clicked. */
  const [tip, setTip] = useState<(Spot & { id: string; pinned: boolean }) | null>(null);
  const spot = (ev: MouseEvent): Spot => {
    const s = stage.current!, box = s.getBoundingClientRect(), size = s.querySelector(".map-size")!.getBoundingClientRect();
    return { x: ev.clientX - size.left, y: ev.clientY - size.top, left: ev.clientX > box.left + s.clientWidth - 280, up: ev.clientY > box.top + s.clientHeight - 130 };
  };
  /** Keeps the middle of what is in view where it is. */
  const zoom = (to: number) => {
    const s = stage.current!, next = Math.min(2, Math.max(0.3, to)), k = next / scale;
    const [x, y] = [(s.scrollLeft + s.clientWidth / 2) * k - s.clientWidth / 2, (s.scrollTop + s.clientHeight / 2) * k - s.clientHeight / 2];
    setScale(next);
    setTip(null);
    requestAnimationFrame(() => s.scrollTo(x, y));
  };
  const started = useRef(false);
  // Start as wide as the screen, with what the address names, or the way in, in view.
  useLayoutEffect(() => {
    const s = stage.current;
    // Live numbers reorder the rows: what the address names is brought back into view once.
    if (!s || !topo || (o && focus === undefined && started.current)) return;
    started.current = true;
    const first = s.clientWidth < 700 ? 1 : Math.min(1.5, Math.max(0.8, s.clientWidth / topo.w));
    setScale(first);
    const n = topo.nodes.get(focus ?? VISITORS) ?? topo.nodes.get(`worker:${focus}`);
    if (!n) return;
    requestAnimationFrame(() => {
      if ((n.y + n.h) * first > s.clientHeight || s.clientWidth < 700) s.scrollTop = n.y * first - Math.min(48, s.clientHeight / 3);
      if ((n.x + n.w) * first > s.clientWidth) s.scrollLeft = n.x * first - s.clientWidth / 3;
    });
  }, [!!o]);
  // A mouse drags the map from any empty spot; touch and trackpads scroll it already.
  const drag = (ev: PointerEvent) => {
    const s = stage.current!;
    if (ev.pointerType !== "mouse" || ev.button !== 0 || (ev.target as Element).closest("button")) return;
    const box = s.getBoundingClientRect();
    if (ev.clientX - box.left > s.clientWidth || ev.clientY - box.top > s.clientHeight) return; // a scrollbar
    const [x, y] = [s.scrollLeft + ev.clientX, s.scrollTop + ev.clientY];
    const move = (e: PointerEvent) => {
      // Captured only once it moves, so that a click still reaches the connection under it.
      if (!s.hasPointerCapture(e.pointerId)) {
        if (Math.hypot(e.clientX - ev.clientX, e.clientY - ev.clientY) < 5) return;
        s.setPointerCapture(e.pointerId);
        s.classList.add("dragging");
      }
      s.scrollTo(x - e.clientX, y - e.clientY);
    };
    const end = () => {
      s.removeEventListener("pointermove", move);
      s.classList.remove("dragging");
    };
    s.addEventListener("pointermove", move);
    for (const name of ["pointerup", "pointercancel"]) window.addEventListener(name, end, { once: true });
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
        <div class="map-stage" ref={stage} tabIndex={0} role="region" aria-label="Network map" onPointerDown={drag} onClick={(ev) => { if (!(ev.target as Element).closest(".link-hit, button")) setTip(null); }}>
          <div class="map-size" style={{ width: `${topo.w * scale}px`, height: `${topo.h * scale}px` }}>
            <div class="map-canvas" style={{ width: `${topo.w}px`, height: `${topo.h}px`, transform: `scale(${scale})` }}>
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
                  >
                    {big || n.kind === "group" ? null : <ToneIcon tone={n.health.tone} />}
                    <b>{n.label}</b>
                    {n.kind === "group" ? <span>{open.has(n.id) ? "Fold" : "Show"}</span> : n.rate !== null ? <span>{amount(n.rate)}/min</span> : null}
                    {big && n.note ? <span>{n.note}</span> : null}
                  </button>
                );
              })}
            </div>
            {tip && tipped ? <LinkTip edge={tipped} topology={topo} at={tip} /> : null}
          </div>
        </div>
        <div class="map-tools">
          <label><input type="checkbox" role="switch" checked={privateOn} onChange={() => setPrivate(!privateOn)} /> Private links</label>
          <label><input type="checkbox" role="switch" checked={directOn} onChange={() => setDirect(!directOn)} /> Direct links</label>
        </div>
        <div class="map-zoom">
          <button type="button" class="btn" aria-label="Zoom in" onClick={() => zoom(scale * 1.2)}>+</button>
          <button type="button" class="btn" aria-label="Zoom out" onClick={() => zoom(scale / 1.2)}>−</button>
          <button type="button" class="btn" title="Show the whole map" onClick={() => { const s = stage.current!; zoom(Math.min(s.clientWidth / topo.w, s.clientHeight / topo.h)); }}>Fit</button>
        </div>
        {selected ? <Side node={selected} topology={topo} shown={shown} range={range} onRange={onRange} onSelect={onSelect} overview={overview} /> : null}
      </div>
    </div>
  );
}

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
