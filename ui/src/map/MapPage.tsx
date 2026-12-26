// The network map: which way requests go, how many, and where they fail. Connections come from the files; line
// thickness and colour from live traffic.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { builtConfig, data } from "../data";
import { NOT_MONITORED, serviceHealth, workerHealth } from "../live/health";
import { amount } from "../live/format";
import { Chart, RangePicker, ToneIcon } from "../live/ui";
import type { Overview, Range, Traffic, WorkerStats, WorkerSummary } from "../live/types";
import { dataOf, panel, pick, useLive, usePanel } from "../live/use";
import { buildMap, nothingReachesIt } from "../model/graph";
import { serviceOf, servicesOf } from "../model/services";
import { shortName } from "../names";
import { toHash } from "../route";
import { buildTopology, CLOUDFLARE, pathOf, thickness, VISITORS, type Measured, type TopoEdge, type TopoNode } from "./topology";

const tone = (e: TopoEdge): string => (e.kind !== "traffic" ? e.kind : e.rate === null ? "unmeasured" : e.health.tone);

const Swatch = ({ class: cls, width }: { class: string; width: number }) => (
  <svg width="34" height="20" viewBox="0 0 34 20" aria-hidden="true">
    <path class={`link ${cls}`} d="M1 10H33" stroke-width={width} />
  </svg>
);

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

  // Bring what the address names, or the way in, into view: the map is taller than most screens.
  const stage = useRef<HTMLDivElement>(null);
  const start = useRef(true);
  useEffect(() => {
    const s = stage.current;
    const n = s && start.current ? topo?.nodes.get(focus ?? VISITORS) ?? topo?.nodes.get(`worker:${focus}`) : undefined;
    start.current = false;
    if (!s || !n) return;
    if (n.y + n.h > s.clientHeight || s.clientWidth < 700) s.scrollTop = n.y - Math.min(48, s.clientHeight / 3);
    if (n.x + n.w > s.clientWidth) s.scrollLeft = n.x - s.clientWidth / 3;
  }, []);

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
  const spare = topo.noFile.filter((n) => ![...topo.nodes.values()].some((x) => x.kind === "outside" && x.members?.includes(n)));
  const unreached = model.nodes.filter((n) => nothingReachesIt(model, n.name)).map((n) => n.name);

  return (
    <div class="page wide map-page">
      <div class="page-head">
        <div>
          <h1>Map</h1>
          <p class="quiet">Lines are what the infra files allow. Pick a box to follow its traffic.</p>
        </div>
        <div class="page-tools">
          <button type="button" class="btn toggle" aria-pressed={privateOn} onClick={() => setPrivate(!privateOn)}>
            Private links
          </button>
          <button type="button" class="btn toggle" aria-pressed={directOn} onClick={() => setDirect(!directOn)}>
            Direct links
          </button>
        </div>
      </div>
      <div class="map-key">
        {[10, 100, 1000, 10_000].map((r, i) => (
          <span key={r}>
            <Swatch class="off" width={thickness(r)} />
            {amount(r)}
            {i === 3 ? " requests a minute" : ""}
          </span>
        ))}
        <span><Swatch class="ok" width={5} />Healthy</span>
        <span><Swatch class="warn" width={5} />Some errors</span>
        <span><Swatch class="bad" width={5} />Open incident</span>
        <span><Swatch class="unmeasured" width={1.5} />Not measured</span>
        <span><Swatch class="private" width={1.5} />Private link</span>
        <span><Swatch class="direct" width={1.5} />Direct, past Cloudflare</span>
      </div>
      {overview.state === "off" || overview.state === "failed" ? <p class="notice">{overview.message} The map shows connections only.</p> : null}
      {o && !o.traffic.ok ? <p class="notice">{o.traffic.message} The map shows connections only.</p> : null}
      <div class="map-split">
        <div class="map-stage" ref={stage} tabIndex={0} role="region" aria-label="Network map">
          <div class="map-canvas" style={{ width: `${topo.w}px`, height: `${topo.h}px` }}>
            {topo.frames.map((f) => (
              <div key={f.title} class="map-frame" style={{ left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` }}>
                <b>{f.title}</b> {f.note}
              </div>
            ))}
            <svg width={topo.w} height={topo.h} viewBox={`0 0 ${topo.w} ${topo.h}`} aria-hidden="true">
              {edges.map((e) => (
                <path key={e.id} class={`link ${tone(e)}${lit ? (lit.edges.has(e.id) ? " lit" : " dim") : ""}`} d={e.d} stroke-width={e.kind === "traffic" ? thickness(e.rate) : 1.5} />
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
        </div>
        <Side node={selected} topology={topo} shown={shown} range={range} onRange={onRange} onSelect={onSelect} overview={overview} />
      </div>
      <div class="cards two">
        <Names title="Not on the map: no file" names={spare} note="DigitalOcean has these droplets, but no infra file says how they connect." />
        <Names title="Nothing reaches these" names={unreached} note="From the files, not live traffic: no site, no swarm and no rule. Only SSH reaches them." />
      </div>
    </div>
  );
}

function Names({ title, names, note }: { title: string; names: string[]; note: string }) {
  if (!names.length) return null;
  return (
    <details class="card">
      <summary>
        <b>{title}</b> <span class="count">{names.length}</span>
      </summary>
      <p class="quiet">{note}</p>
      <ul class="names">
        {names.map((n) => (
          <li key={n}>
            <a href={toHash({ view: "droplet", name: n })}>{n}</a>
          </li>
        ))}
      </ul>
    </details>
  );
}

function Side({ node, topology, shown, range, onRange, onSelect, overview }: {
  node: TopoNode | null;
  topology: ReturnType<typeof buildTopology>;
  shown(e: TopoEdge): boolean;
  range: Range;
  onRange(r: Range): void;
  onSelect(id: string | null): void;
  overview: ReturnType<typeof useLive<Overview>>;
}) {
  const name = node?.kind === "worker" ? node.label : node?.id;
  const everything = !node || node.id === CLOUDFLARE || node.id === VISITORS;
  const droplet = usePanel<Traffic>(node?.kind === "droplet" && node.rate !== null ? `/api/traffic?name=${encodeURIComponent(name!)}&range=${range}` : null);
  const worker = usePanel<WorkerStats>(node?.kind === "worker" ? `/api/worker?name=${encodeURIComponent(name!)}&range=${range}` : null);
  const all = useLive<Overview>(everything ? `/api/overview?range=${range}` : null);
  const live = everything ? pick(panel(pick(all, (x) => x.traffic)), (x) => x.requests) : node.kind === "worker" ? pick(worker, (x) => x.requests) : pick(droplet, (x) => x.requests);
  const charted = everything ? overview.state === "ready" : node.kind === "worker" || (node.kind === "droplet" && node.rate !== null);

  const list = (title: string, mine: "from" | "to", other: "from" | "to") => {
    const rows = node ? topology.edges.filter((e) => e[mine] === node.id && shown(e)).sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1)) : [];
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
        <h2>{node ? node.label : "Everything"}</h2>
        <p class="quiet">
          {node ? `${node.place}. ${node.kind === "outside" ? "Reach these droplets by their public address." : `${node.health.text}.`}` : `${[...topology.nodes.values()].filter((n) => n.kind === "worker").length} Workers and every droplet with a file.`}
        </p>
      </div>
      {charted ? (
        <>
          <RangePicker value={range} onPick={onRange} />
          <Chart title="Requests per minute" lines={[{ name: "Requests", series: dataOf(live) }]} live={live} height={80} />
        </>
      ) : null}
      {node?.kind === "outside" ? <ul class="names">{node.members!.map((m) => <li key={m} class="mono">{m}</li>)}</ul> : null}
      {list("Gets traffic from", "to", "from")}
      {list("Sends to", "from", "to")}
      {node?.kind === "droplet" || node?.kind === "worker" ? (
        <a class="btn primary" href={toHash({ view: node.kind, name: name! })}>
          Open details
        </a>
      ) : null}
      {node ? (
        <button type="button" class="btn" onClick={() => onSelect(null)}>
          Clear
        </button>
      ) : null}
    </aside>
  );
}
