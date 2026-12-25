// The map screen: toolbar (search, chips), the SVG canvas (pan, zoom, card drag) and the inspector.
// Behaviour follows the approved prototype (Zones layout). Positions come from layout.ts and the
// pan/zoom maths from viewport.ts; the view transform is written straight to the DOM, not rendered.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { desiredWeb } from "../../../src/core/desired.js";
import { loadInfraFiles } from "../../../src/core/loader.js";
import type { InfraConfig } from "../../../src/core/model.js";
import { data } from "../data";
import { buildMap, nothingReachesIt, type MapModel, type MapNode } from "../model/graph";
import { monitoringViews } from "../model/monitoring";
import { Inspector } from "./Inspector";
import { card, edgePath, extraX, layoutZones, lit, NODE_H } from "./layout";
import { Search } from "./Search";
import { between, boundsOf, fitView, transform, zoomAt, type Area, type Bounds, type View } from "./viewport";

export interface MapViewProps {
  /** Droplet to select and zoom to. */
  focus?: string;
  onEdit(name: string): void;
  /** A droplet with no file: start a new file for it. */
  onAdopt(name: string): void;
  /** The selection changed (null: cleared), so the page can keep #map/{droplet} in step. */
  onSelect?(name: string | null): void;
}

type Loaded = { config: InfraConfig; m: MapModel } | { config?: undefined; errors: number };

export function MapView(props: MapViewProps) {
  const loaded = useMemo((): Loaded => {
    const r = loadInfraFiles(data.files);
    if (!r.config) return { errors: r.diagnostics.filter((d) => d.level === "error").length };
    return { config: r.config, m: buildMap(r.config, data.snapshot) };
  }, []);
  if (!loaded.config) {
    return <p class="map-error">The infra files don't load ({loaded.errors} errors), so there is no map. Open a file in the editor to see the errors.</p>;
  }
  return <MapScreen {...props} config={loaded.config} m={loaded.m} />;
}

const NARROW = "(max-width: 720px)";
/** How much deeper a web edge bends than a firewall edge, in world units. */
const WEB_BEND = 36;
const isNarrow = (): boolean => window.matchMedia(NARROW).matches;
const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

type Gesture =
  | { type: "pinch"; d: number; k: number }
  | { type: "node"; name: string; sx: number; sy: number; moved: boolean }
  | { type: "pan"; sx: number; sy: number; vx: number; vy: number; moved: boolean };

function MapScreen({ config, m, focus, onEdit, onAdopt, onSelect }: MapViewProps & { config: InfraConfig; m: MapModel }) {
  const account = config.account;
  const monitoring = useMemo(() => monitoringViews(config), [config]);
  const stageRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const worldRef = useRef<SVGGElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const anim = useRef(0);
  const pendingFrame = useRef(0);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<Gesture | null>(null);

  const [portrait, setPortrait] = useState(false);
  const [narrow, setNarrow] = useState(isNarrow);
  const [sel, setSel] = useState<string | null>(null);
  const [port, setPort] = useState<string | null>(null);
  const [nothingMode, setNothingMode] = useState(false);
  const [panel, setPanel] = useState<"open" | "min" | "hidden">(() => (isNarrow() ? "min" : "open"));
  const [, redraw] = useState(0);

  const layout = useMemo(() => layoutZones(m, account, portrait), [m, account, portrait]);
  // Dragged cards move here; a new layout (resize to portrait or back) starts from the packed positions.
  const pos = useMemo(() => new Map([...layout.pos].map(([k, p]) => [k, { ...p }])), [layout]);
  const cards = useMemo(() => new Map(m.nodes.map((n) => [n.name, card(n, account)])), [m, account]);
  const nothing = useMemo(() => m.nodes.filter((n) => nothingReachesIt(m, n.name)).map((n) => n.name), [m]);
  const tunnels = useMemo(() => m.nodes.filter((n) => n.file?.tunnel).map((n) => n.name), [m]);
  const shown = useMemo(() => (sel ? lit(m, sel, port) : null), [m, sel, port]);
  const edges = m.edges.filter((e) => e.from !== e.to && pos.has(e.from) && pos.has(e.to));
  const webEdges = m.webEdges.filter((e) => e.from !== e.to && pos.has(e.from) && pos.has(e.to));

  const setView = (v: View): void => {
    view.current = v;
    worldRef.current?.setAttribute("transform", transform(v));
  };
  const animateTo = (target: View): void => {
    cancelAnimationFrame(anim.current);
    if (reducedMotion()) return setView(target);
    const from = view.current;
    const t0 = performance.now();
    const step = (now: number): void => {
      const t = Math.min(1, (now - t0) / 420);
      setView(between(from, target, t));
      if (t < 1) anim.current = requestAnimationFrame(step);
    };
    anim.current = requestAnimationFrame(step);
  };
  /** The part of the canvas the inspector doesn't cover. */
  const visibleArea = (): Area => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0, w: 0, h: 0 };
    const r = svg.getBoundingClientRect();
    const pe = panelRef.current;
    if (!pe) return { x: 0, y: 0, w: r.width, h: r.height };
    const pr = pe.getBoundingClientRect();
    if (isNarrow()) return { x: 0, y: 0, w: r.width, h: Math.max(160, pr.top - r.top) };
    return { x: 0, y: 0, w: Math.max(200, pr.left - r.left), h: r.height };
  };
  const fitTo = (b: Bounds, maxK: number, animate = true): void => {
    const v = fitView(b, visibleArea(), maxK);
    if (!v) return;
    if (animate) animateTo(v);
    else {
      cancelAnimationFrame(anim.current);
      setView(v);
    }
  };
  const fitAll = (animate = true): void => fitTo(boundsOf(layout, pos), 1.2, animate);
  /** Frame a droplet with the droplets it calls and is called by. */
  const frame = (name: string): void => {
    const p = pos.get(name);
    if (!p) return;
    const near = new Set([name]);
    for (const e of [...m.edges, ...m.webEdges]) {
      if (e.to === name && pos.has(e.from)) near.add(e.from);
      if (e.from === name && pos.has(e.to)) near.add(e.to);
    }
    const b = near.size > 1 ? boundsOf(layout, pos, near) : { x0: p.x - 260, x1: p.x + 260, y0: p.y - 160, y1: p.y + 160 };
    fitTo(b, 1.6);
  };
  const showPanel = (): void => setPanel((s) => (s === "hidden" ? "open" : s));
  const clear = (): void => {
    setSel(null);
    setPort(null);
    setNothingMode(false);
    if (sel) onSelect?.(null);
  };
  const select = (name: string, zoom = true): void => {
    setSel(name);
    setPort(null);
    setNothingMode(false);
    setPanel("open");
    onSelect?.(name);
    // After the panel has rendered, so the framing leaves room for it.
    if (zoom) {
      cancelAnimationFrame(pendingFrame.current);
      pendingFrame.current = requestAnimationFrame(() => api.current.frame(name));
    }
  };

  // Listeners registered once call through this, so they always see the current render.
  const api = useRef({ frame, fitAll, select, clear, sel, nothingMode });
  api.current = { frame, fitAll, select, clear, sel, nothingMode };

  useEffect(() => {
    const svg = svgRef.current!;
    const stage = stageRef.current!;
    const measure = (): void => {
      setPortrait(stage.clientWidth < stage.clientHeight * 1.05);
      setNarrow(isNarrow());
    };
    measure();
    const first = requestAnimationFrame(() => {
      const a = api.current;
      if (focus && m.nodes.some((n) => n.name === focus)) a.select(focus);
      else a.fitAll(false);
    });
    const onWheel = (ev: WheelEvent): void => {
      ev.preventDefault();
      cancelAnimationFrame(anim.current);
      const r = svg.getBoundingClientRect();
      setView(zoomAt(view.current, Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0018)), ev.clientX - r.left, ev.clientY - r.top));
    };
    const onKey = (ev: KeyboardEvent): void => {
      const t = ev.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (ev.key === "/") {
        ev.preventDefault();
        searchRef.current?.focus();
      } else if (ev.key === "Escape" && (api.current.sel || api.current.nothingMode)) {
        api.current.clear();
      }
    };
    let timer = 0;
    let refit = 0;
    const onResize = (): void => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        measure();
        refit = requestAnimationFrame(() => {
          const a = api.current;
          if (a.sel) a.frame(a.sel);
          else a.fitAll(false);
        });
      }, 200);
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(pendingFrame.current);
      cancelAnimationFrame(refit);
      cancelAnimationFrame(anim.current);
      clearTimeout(timer);
      svg.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
    // Mount only: later focus changes are handled below.
  }, []);

  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    // A focus that is already the selection came from onSelect: no re-zoom. No focus (#map): none.
    const a = api.current;
    if (!focus) {
      if (a.sel) a.clear();
    } else if (focus !== a.sel && m.nodes.some((n) => n.name === focus)) a.select(focus);
  }, [focus, m]);

  const onPointerDown = (ev: PointerEvent): void => {
    const svg = svgRef.current!;
    svg.setPointerCapture(ev.pointerId);
    pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    cancelAnimationFrame(anim.current);
    if (pointers.current.size === 2) {
      const [p, q] = [...pointers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      gesture.current = { type: "pinch", d: Math.hypot(p.x - q.x, p.y - q.y) || 1, k: view.current.k };
      return;
    }
    const name = (ev.target as Element).closest("[data-name]")?.getAttribute("data-name");
    gesture.current = name
      ? { type: "node", name, sx: ev.clientX, sy: ev.clientY, moved: false }
      : { type: "pan", sx: ev.clientX, sy: ev.clientY, vx: view.current.x, vy: view.current.y, moved: false };
  };
  const onPointerMove = (ev: PointerEvent): void => {
    const prev = pointers.current.get(ev.pointerId);
    if (!prev) return;
    pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    const g = gesture.current;
    if (!g) return;
    const svg = svgRef.current!;
    if (g.type === "pinch") {
      if (pointers.current.size !== 2) return;
      const [p, q] = [...pointers.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      const r = svg.getBoundingClientRect();
      const d = Math.hypot(p.x - q.x, p.y - q.y);
      setView(zoomAt(view.current, (g.k * d) / g.d / view.current.k, (p.x + q.x) / 2 - r.left, (p.y + q.y) / 2 - r.top));
      return;
    }
    const dx = ev.clientX - g.sx;
    const dy = ev.clientY - g.sy;
    if (!g.moved && Math.hypot(dx, dy) < 5) return;
    g.moved = true;
    if (g.type === "pan") {
      svg.classList.add("panning");
      setView({ ...view.current, x: g.vx + dx, y: g.vy + dy });
    } else {
      const p = pos.get(g.name);
      if (!p) return;
      p.x += (ev.clientX - prev.x) / view.current.k;
      p.y += (ev.clientY - prev.y) / view.current.k;
      redraw((t) => t + 1);
    }
  };
  const onPointerEnd = (ev: PointerEvent): void => {
    pointers.current.delete(ev.pointerId);
    svgRef.current?.classList.remove("panning");
    const g = gesture.current;
    if (g && g.type !== "pinch" && !g.moved && pointers.current.size === 0) {
      // A tap: on a card selects it, on the background clears the selection.
      if (g.type === "node") select(g.name, false);
      else if (sel || nothingMode) clear();
    }
    if (pointers.current.size === 0 || g?.type === "pinch") gesture.current = null;
  };
  const zoomCentre = (f: number): void => {
    const r = svgRef.current!.getBoundingClientRect();
    cancelAnimationFrame(anim.current);
    setView(zoomAt(view.current, f, r.width / 2, r.height / 2));
  };

  const svgClass = ["map", sel && "focus", nothingMode && !sel && "nothingmode"].filter(Boolean).join(" ");

  return (
    <div class="mapview">
      <div class="bar">
        <Search nodes={m.nodes} inputRef={searchRef} onPick={(n) => select(n)} />
        <div class="chips">
          <button
            class="chip"
            onClick={() => {
              clear();
              showPanel();
              fitAll();
            }}
          >
            <b>{m.nodes.length}</b> droplets
          </button>
          <button
            class="chip warn"
            aria-pressed={nothingMode}
            onClick={() => {
              const on = !nothingMode;
              clear();
              setNothingMode(on);
              showPanel();
              if (on) fitTo(boundsOf(layout, pos, nothing), 1.2);
            }}
          >
            <b>{nothing.length}</b> Nothing reaches it
          </button>
          {tunnels.length > 0 && (
            <button
              class="chip tunnel"
              onClick={() => {
                clear();
                showPanel();
                fitTo(boundsOf(layout, pos, tunnels), 1.4);
              }}
            >
              <b>{tunnels.length}</b> tunnel connector{tunnels.length === 1 ? "" : "s"}
            </button>
          )}
        </div>
      </div>
      <div class="stage" ref={stageRef}>
        <svg
          class={svgClass}
          ref={svgRef}
          aria-label="Droplet map"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        >
          <defs>
            <pattern id="map-grid" width="24" height="24" patternUnits="userSpaceOnUse">
              <circle cx="1" cy="1" r="1" class="dots" />
            </pattern>
            <marker id="map-ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,1L10,5L0,9z" class="arrow" />
            </marker>
            <marker id="map-ahh" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,1L10,5L0,9z" class="arrow-hl" />
            </marker>
          </defs>
          <rect width="100%" height="100%" fill="url(#map-grid)" />
          <g ref={worldRef} transform={transform(view.current)}>
            <g>
              {layout.zones.map((z) => (
                <g key={z.key} class={`zone ${z.kind}`}>
                  <rect x={z.x} y={z.y} width={z.w} height={z.h} rx="14" />
                  <text class="t" x={z.x + 22} y={z.y + 28}>
                    {z.title}
                  </text>
                  <text class="s" x={z.x + 22} y={z.y + 45}>
                    {z.subtitle}
                  </text>
                </g>
              ))}
              {layout.clusters.map((c) => (
                <g key={`${c.cluster}@${c.x},${c.y}`} class="cluster">
                  <rect x={c.x} y={c.y} width={c.w} height={c.h} rx="9" />
                  <text x={c.x + 12} y={c.y + 19}>
                    swarm · {c.cluster}
                  </text>
                </g>
              ))}
            </g>
            <g>
              {edges.map((e, i) => {
                const on = !!shown?.edges.includes(e);
                const g = edgePath(pos.get(e.from)!, pos.get(e.to)!);
                return (
                  // A file may list the same caller twice (different ports or notes).
                  <g key={`${e.from}>${e.to}#${i}`} class={`edge${on ? " hl" : ""}`}>
                    <path d={g.d} marker-end={on ? "url(#map-ahh)" : "url(#map-ah)"} />
                    <text x={g.mx} y={g.my + 3} text-anchor="middle">
                      {e.ports.join(", ")}
                    </text>
                  </g>
                );
              })}
              {webEdges.map((e) => {
                const on = !!shown?.web.includes(e);
                // Deeper bend: clear of a firewall edge between the same two cards.
                const g = edgePath(pos.get(e.from)!, pos.get(e.to)!, WEB_BEND);
                return (
                  <g key={`${e.from}>${e.to}@web`} class={`edge web${on ? " hl" : ""}`}>
                    <path d={g.d} marker-end={on ? "url(#map-ahh)" : "url(#map-ah)"} />
                    <text x={g.mx} y={g.my + 3} text-anchor="middle">
                      via Cloudflare · {e.paths.join(", ")}
                    </text>
                    <title>{`${e.from} calls ${e.to} via Cloudflare: ${e.paths.join(", ")}`}</title>
                  </g>
                );
              })}
            </g>
            <g>
              {m.nodes.map((n) => (
                <Card
                  key={n.name}
                  n={n}
                  c={cards.get(n.name)!}
                  p={pos.get(n.name)}
                  cls={[
                    nothing.includes(n.name) && "nothing",
                    !n.file && "nofile",
                    n.file?.swarm?.role === "manager" && "mgr",
                    n.file?.tunnel && "tunnel",
                    shown?.nodes.has(n.name) && "hl",
                    shown?.out.has(n.name) && "out",
                    sel === n.name && "sel",
                  ]}
                />
              ))}
            </g>
          </g>
        </svg>
        <div class="zoom">
          <button aria-label="Zoom in" onClick={() => zoomCentre(1.3)}>
            +
          </button>
          <button aria-label="Zoom out" onClick={() => zoomCentre(1 / 1.3)}>
            −
          </button>
          <button class="fit" aria-label="Fit everything" onClick={() => fitAll()}>
            fit
          </button>
        </div>
        <div class="legend" aria-hidden="true">
          <span>
            <i class="lp" />
            public site
          </span>
          <span>
            <i class="ls" />
            staff-only site
          </span>
          <span>
            <i class="lw" />
            swarm cluster
          </span>
          <span>
            <i class="lu" />
            Nothing reaches it
          </span>
          <span>
            <i class="lt" />
            tunnel connector
          </span>
          <span>→ allowed to call</span>
          <span>⇢ calls the site via Cloudflare</span>
          <span class="note">
            Short names drop .{account.email_domain} · drag to pan, scroll or pinch to zoom, drag a box to move it
          </span>
        </div>
        {panel !== "hidden" && (
          <Inspector
            m={m}
            account={account}
            monitoring={monitoring.find((view) => view.node === sel)}
            data={data}
            sel={sel}
            port={port}
            min={panel === "min"}
            narrow={narrow}
            panelRef={panelRef}
            onGo={(n) => select(n)}
            onPort={(q) => setPort(q)}
            onClose={() => {
              if (sel) clear();
              else if (narrow) setPanel((s) => (s === "min" ? "open" : "min"));
              else setPanel("hidden");
            }}
            onEdit={onEdit}
            onAdopt={onAdopt}
          />
        )}
      </div>
    </div>
  );
}

function Card({ n, c, p, cls }: { n: MapNode; c: ReturnType<typeof card>; p?: { x: number; y: number; w: number }; cls: Array<string | false | undefined> }) {
  if (!p) return null;
  const web = n.file && desiredWeb(n.file);
  const mid = NODE_H / 2;
  return (
    <g class={["node", ...cls].filter(Boolean).join(" ")} data-name={n.name} transform={`translate(${p.x - p.w / 2},${p.y - mid})`}>
      <rect class="b" width={p.w} height={NODE_H} rx="7" />
      {n.file?.tunnel ? (
        <path class="dot-tunnel" d={`M13 ${mid - 5}l5 5l-5 5l-5 -5z`} />
      ) : web ? (
        <circle class={web.rootOpen ? "dot-pub" : "dot-staff"} cx="13" cy={mid} r="4" />
      ) : (
        <circle class="dot-none" cx="13" cy={mid} r="2.2" />
      )}
      <text class="l" x="23" y={mid + 4}>
        {c.label}
      </text>
      {c.extra && (
        <text class="x" x={extraX(c)} y={mid + 4}>
          {c.extra}
        </text>
      )}
      <title>{n.file?.tunnel ? `${n.name} (tunnel connector for ${n.file.tunnel.toUpperCase()})` : n.name}</title>
    </g>
  );
}
