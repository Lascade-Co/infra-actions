// The network as the files declare it, placed left to right the way a request travels: visitors, Cloudflare, the
// tunnel of each region, the services behind it, and the private droplets those use. Pure: no DOM, no live fetches.
import type { AccountConfig, WorkerEntry } from "../../../src/core/model.js";
import type { Health } from "../live/health";
import type { MapModel, MapNode } from "../model/graph";
import { shortName } from "../names";

export type NodeKind = "source" | "cloudflare" | "tunnel" | "droplet" | "worker" | "group" | "outside";
export interface TopoNode {
  id: string;
  kind: NodeKind;
  label: string;
  /** Where it is, in words: "nyc1", "Cloudflare". */
  place: string;
  note?: string;
  /** Requests per minute; null when nothing measures it. */
  rate: number | null;
  health: Health;
  x: number;
  y: number;
  w: number;
  h: number;
  /** A group's droplets, or the names behind an outside box. */
  members?: string[];
}
export interface TopoEdge {
  id: string;
  from: string;
  to: string;
  /** traffic: web requests. private: over a region's private network. direct: to the public address, past Cloudflare. */
  kind: "traffic" | "private" | "direct";
  rate: number | null;
  health: Health;
  /** Ports, or what the link is. */
  how: string;
  d: string;
}
export interface Frame {
  title: string;
  note: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Topology {
  nodes: Map<string, TopoNode>;
  edges: TopoEdge[];
  frames: Frame[];
  w: number;
  h: number;
  /** Droplets on no line at all: DigitalOcean has them, no file does. */
  noFile: string[];
}

export interface Measured {
  /** Requests per minute, or null when not measured. */
  rate: number | null;
  health: Health;
}
export interface TopologyInput {
  model: MapModel;
  account: AccountConfig;
  workers: readonly WorkerEntry[];
  /** By droplet or Worker name. */
  measure(name: string): Measured;
  /** Group ids shown opened up. */
  open?: ReadonlySet<string>;
}

export const VISITORS = "@visitors", STAFF = "@staff", CLOUDFLARE = "@cloudflare", OUTSIDE = "@outside";
export const tunnelId = (region: string): string => `@tunnel/${region}`;

const ROW = 44, H = 36, HEAD = 54;
const X = { source: 20, cloudflare: 190, tunnel: 400, service: 610, peer: 876 } as const;
const W = { source: 132, cloudflare: 132, tunnel: 136, service: 236, peer: 150, worker: 156 } as const;
const PEER_STEP = W.peer + 14;
/** Fewer rows than this aren't worth folding away. */
const MIN_GROUP = 3;
const NO_HEALTH: Health = { tone: "off", text: "Not measured" };

/** Line thickness for requests a minute: 10 is about 3, 1,000 about 10, 10,000 about 19. */
export const thickness = (rate: number | null): number => (rate ? Math.round((1.5 + 0.85 * rate ** 0.33) * 10) / 10 : 1.5);

/** The health of a line many share: the worst of those that carry a tenth of it or more, so that a small service in
 *  trouble marks its own line and not the way in for everyone. */
const sharedHealth = (all: readonly TopoNode[]): Health => {
  const total = all.reduce((s, n) => s + (n.rate ?? 0), 0);
  const list = all.filter((n) => n.rate !== null && n.rate >= total / 10).map((n) => n.health);
  const order = ["bad", "warn", "ok"] as const;
  for (const tone of order) {
    const h = list.find((x) => x.tone === tone);
    if (h) return h;
  }
  return NO_HEALTH;
};

interface Row {
  id: string;
  root?: MapNode;
  peers: MapNode[];
  members?: string[];
  label: string;
}

export function buildTopology({ model, account, workers, measure, open = new Set() }: TopologyInput): Topology {
  const nodes = new Map<string, TopoNode>();
  const edges: TopoEdge[] = [];
  const frames: Frame[] = [];
  const short = (n: string) => shortName(n, account);
  const byName = new Map(model.nodes.map((n) => [n.name, n]));
  const files = model.nodes.filter((n) => n.file);
  const add = (n: Omit<TopoNode, "health" | "rate"> & Partial<Measured>): TopoNode => {
    const node = { rate: null, health: NO_HEALTH, ...n };
    nodes.set(n.id, node);
    return node;
  };

  // ---- Which droplets stand in a row together: a site, then what it uses privately.
  const rootOf = new Map<string, string>();
  const isSite = (n: MapNode | undefined) => !!n?.file?.web;
  for (const n of files) {
    if (isSite(n)) continue;
    const { swarm, allow } = n.file!;
    const mates = swarm ? (model.clusters.get(swarm.cluster) ?? []) : [];
    const root =
      mates.find((m) => isSite(byName.get(m))) ??
      allow.droplet.map((a) => a.from).find((from) => isSite(byName.get(from)) && byName.get(from)!.region === n.region) ??
      mates.find((m) => m !== n.name && mates.indexOf(m) === 0);
    if (root && root !== n.name) rootOf.set(n.name, root);
  }
  const linked = new Set(model.edges.flatMap((e) => (e.from === e.to ? [] : [e.from, e.to])));

  const regions = [...new Set(files.map((n) => n.region ?? ""))];
  const weight = (r: string) => files.filter((n) => (n.region ?? "") === r).reduce((s, n) => s + (measure(n.name).rate ?? 0), 0);
  const primary = account.digitalocean.regions.prod;
  regions.sort((a, b) => Number(b === primary) - Number(a === primary) || weight(b) - weight(a) || (a < b ? -1 : 1));

  let top = 24;
  let right: number = X.peer + PEER_STEP;
  const rowsOf = new Map<string, Row[]>();
  for (const region of regions) {
    const own = files.filter((n) => (n.region ?? "") === region);
    const roots = own.filter((n) => !rootOf.has(n.name));
    const rows = roots.map((root): Row => ({ id: root.name, root, label: short(root.name), peers: own.filter((n) => rootOf.get(n.name) === root.name) }));
    // Quiet, unmeasured droplets that nothing on the map connects to fold into one row per kind.
    const kindOf = (r: Row): string | null => {
      const f = r.root!.file!;
      if (r.peers.length || linked.has(r.id) || measure(r.id).health.tone !== "off" || f.swarm) return null;
      return !f.web ? "with no site" : (f.env ?? "with no env") === "prod" ? null : f.env === "internal" ? "internal tools" : f.env === "staging" ? "staging sites" : "sites with no env";
    };
    const folded = new Map<string, Row[]>();
    for (const r of rows) {
      const k = kindOf(r);
      if (k) folded.set(k, [...(folded.get(k) ?? []), r]);
    }
    const busy = (r: Row) => measure(r.id).rate ?? -1;
    const byTraffic = (a: Row, b: Row) => busy(b) - busy(a) || b.peers.length - a.peers.length || (a.label < b.label ? -1 : 1);
    const list = rows.filter((r) => !((folded.get(kindOf(r) ?? "")?.length ?? 0) >= MIN_GROUP)).sort(byTraffic);
    for (const [k, members] of folded) {
      if (members.length < MIN_GROUP) continue;
      const id = `@group/${region}/${k}`;
      list.push({ id, peers: [], members: members.map((r) => r.id), label: `${members.length} ${k === "with no site" ? "droplets " : ""}${k}` });
      if (open.has(id)) list.push(...members.sort(byTraffic));
    }
    rowsOf.set(region, list);

    const y0 = top + HEAD;
    list.forEach((r, i) => {
      const y = y0 + i * ROW;
      if (r.members) add({ id: r.id, kind: "group", label: r.label, place: region, x: X.service, y, w: W.service, h: H, members: r.members });
      else add({ id: r.id, kind: "droplet", label: r.label, place: region || "No region", x: X.service, y, w: W.service, h: H, ...measure(r.id) });
      r.peers.forEach((p, j) => {
        add({ id: p.name, kind: "droplet", label: short(p.name), place: region, x: X.peer + j * PEER_STEP, y, w: W.peer, h: H, ...measure(p.name) });
        right = Math.max(right, X.peer + (j + 1) * PEER_STEP);
      });
    });
    const height = HEAD + Math.max(list.length, 3) * ROW + 8;
    frames.push({ title: region || "No region", note: `${own.length} droplet${own.length === 1 ? "" : "s"}${region ? " on a private network" : ": env not set and not in the droplet list"}`, x: X.tunnel - 16, y: top, w: 0, h: height });
    top += height + 16;
  }

  // ---- Traffic: tunnels, Cloudflare, visitors, Workers.
  const curve = (x1: number, y1: number, x2: number, y2: number) => {
    const m = (x1 + x2) / 2;
    return `M${x1} ${y1}C${m} ${y1} ${m} ${y2} ${x2} ${y2}`;
  };
  /** Lines leaving a box side by side, each with room for its own thickness. */
  const fan = (from: TopoNode, to: TopoNode[], how: string) => {
    const total = to.reduce((s, n) => s + thickness(n.rate) + 1, 0);
    let y = from.y + from.h / 2 - total / 2;
    for (const n of to) {
      const t = thickness(n.rate);
      edges.push({ id: `${from.id}>${n.id}`, from: from.id, to: n.id, kind: "traffic", rate: n.rate, health: n.health, how, d: curve(from.x + from.w, y + t / 2, n.x, n.y + n.h / 2) });
      y += t + 1;
    }
  };
  const total = (list: TopoNode[]): number | null => {
    const known = list.flatMap((n) => (n.rate === null ? [] : [n.rate]));
    return known.length ? known.reduce((a, b) => a + b, 0) : null;
  };
  const tunnels: TopoNode[] = [];
  regions.forEach((region, i) => {
    if (!region || !account.cloudflare.tunnels[region]) return;
    const served = rowsOf.get(region)!.flatMap((r) => {
      const n = nodes.get(r.id)!;
      return n.kind === "group" ? (byName.get(r.members![0]!)!.file!.web && !open.has(r.id) ? [n] : []) : isSite(r.root) ? [n] : [];
    });
    if (!served.length) return;
    const f = frames[i]!;
    const h = Math.min(f.h - HEAD - 8, Math.max(76, 44 + served.reduce((s, n) => s + thickness(n.rate) + 1, 0)));
    const t = add({ id: tunnelId(region), kind: "tunnel", label: `Tunnel ${region}`, place: region, note: `${served.length} way${served.length === 1 ? "" : "s"} in`, x: X.tunnel, y: f.y + HEAD + Math.min(120, Math.max(0, (f.h - HEAD - h) / 4)), w: W.tunnel, h, rate: total(served), health: sharedHealth(served) });
    tunnels.push(t);
    fan(t, served, "through the tunnel");
  });

  const cfY = tunnels[0]?.y ?? 80;
  const workerNodes = workers.map((w, i) => add({ id: `worker:${w.file.name}`, kind: "worker", label: w.file.name, place: "Cloudflare", x: X.cloudflare - 12, y: 0 + i, w: W.worker, h: H, ...measure(w.file.name) }));
  const all = [...tunnels, ...workerNodes];
  const cfH = Math.max(150, 60 + all.reduce((s, n) => s + thickness(n.rate) + 1, 0));
  const cloud = add({ id: CLOUDFLARE, kind: "cloudflare", label: "Cloudflare", place: "Edge", note: "checks sign-in", x: X.cloudflare, y: cfY, w: W.cloudflare, h: cfH, rate: total(all), health: sharedHealth(all) });
  add({ id: VISITORS, kind: "source", label: "Visitors", place: "Internet", x: X.source, y: cfY, w: W.source, h: 62, rate: cloud.rate, health: cloud.health });
  add({ id: STAFF, kind: "source", label: "Staff", place: "Internet", note: "signed in", x: X.source, y: cfY + cfH - 62, w: W.source, h: 62 });
  fan(cloud, tunnels, "through the tunnel");
  edges.push({ id: "visitors", from: VISITORS, to: CLOUDFLARE, kind: "traffic", rate: cloud.rate, health: cloud.health, how: "public sites", d: `M${X.source + W.source} ${cfY + 31}H${X.cloudflare}` });
  edges.push({ id: "staff", from: STAFF, to: CLOUDFLARE, kind: "traffic", rate: null, health: NO_HEALTH, how: "staff sites", d: `M${X.source + W.source} ${cfY + cfH - 31}H${X.cloudflare}` });

  let below = cfY + cfH + 60;
  if (workerNodes.length) {
    frames.push({ title: "Workers", note: "", x: X.cloudflare - 24, y: below, w: W.worker + 24, h: 44 + workerNodes.length * ROW });
    workerNodes.forEach((n, i) => {
      n.y = below + 40 + i * ROW;
      // Past the boxes above it, down their right side.
      const right = X.cloudflare + W.cloudflare, lane = right + 10, y = n.y + H / 2;
      const d = i === 0 ? `M${right - 30} ${cfY + cfH}V${n.y}` : `M${right} ${cfY + cfH - 20}Q${lane + 4} ${cfY + cfH - 20} ${lane + 4} ${cfY + cfH - 10}V${y - 8}Q${lane + 4} ${y} ${n.x + n.w} ${y}`;
      edges.push({ id: `cf>${n.id}`, from: CLOUDFLARE, to: n.id, kind: "traffic", rate: n.rate, health: n.health, how: "runs at the edge", d });
    });
    below += 44 + workerNodes.length * ROW + 40;
  }

  // ---- Private links. Members folded into a group have none, by the rule above.
  const pair = new Map<string, { from: string; to: string; how: Set<string> }>();
  const link = (from: string, to: string, how: string) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const k = `${from}\n${to}`;
    const p = pair.get(k) ?? { from, to, how: new Set<string>() };
    p.how.add(how);
    pair.set(k, p);
  };
  for (const [name, root] of rootOf) {
    const swarm = byName.get(name)!.file!.swarm;
    if (swarm && byName.get(root)!.file!.swarm?.cluster === swarm.cluster) link(root, name, `swarm ${swarm.cluster}`);
  }
  for (const e of model.edges) for (const p of e.ports) link(e.from, e.to, p);
  let lane = 0;
  const gutter = right + 4;
  for (const { from, to, how } of pair.values()) {
    const a = nodes.get(from)!, b = nodes.get(to)!;
    let d: string;
    if (a.y === b.y) {
      const [l, r] = a.x < b.x ? [a, b] : [b, a];
      // Neighbours: straight. Further along the row: under the boxes between.
      d = r.x - (l.x + l.w) < 40 ? `M${l.x + l.w} ${l.y + H / 2}H${r.x}` : `M${l.x + l.w - 24} ${l.y + H}q0 5 8 5H${r.x + 16}q8 0 8 -5`;
    } else if (a.x === X.service && b.x === X.service) {
      const x = X.service + W.service, y1 = a.y + 26, y2 = b.y + (b.y > a.y ? 10 : 26);
      d = `M${x} ${y1}C${x + 26} ${y1} ${x + 26} ${y2} ${x} ${y2}`;
    } else {
      // Out through the gap under each row to a lane of its own at the far right, and back.
      const x = gutter + (lane++ % 8) * 7;
      const under = (n: TopoNode) => n.y + H + 4;
      const [y1, y2] = [under(a), under(b)], turn = y2 > y1 ? 8 : -8;
      d = `M${a.x + a.w - 20} ${a.y + H}V${y1}H${x - 8}Q${x} ${y1} ${x} ${y1 + turn}V${y2 - turn}Q${x} ${y2} ${x - 8} ${y2}H${b.x + b.w - 20}V${b.y + H}`;
    }
    edges.push({ id: `private:${from}>${to}`, from, to, kind: "private", rate: null, health: NO_HEALTH, how: [...how].join(", "), d });
  }

  // ---- Straight to a droplet's public address, past Cloudflare.
  const owner = new Map(model.nodes.flatMap((n) => (n.snap?.public_ipv4 ? [[n.snap.public_ipv4, n.name] as const] : [])));
  const callers = new Set<string>();
  const direct = new Map<string, Set<string>>();
  for (const n of files) {
    for (const a of n.file!.allow.ip) {
      const ip = a.from.replace(/\/32$/, "");
      callers.add(owner.get(ip) ?? ip);
      if (!nodes.has(n.name)) continue;
      const ports = direct.get(n.name) ?? new Set();
      for (const p of a.ports) ports.add(`${p.from === p.to ? p.from : `${p.from}-${p.to}`}/${p.protocol}`);
      direct.set(n.name, ports);
    }
  }
  if (direct.size) {
    const droplets = [...callers].every((c) => byName.has(c));
    const box = add({ id: OUTSIDE, kind: "outside", label: `${callers.size} ${droplets ? "other droplet" : "outside server"}${callers.size === 1 ? "" : "s"}`, place: "Outside the private networks", note: "by public address", x: X.cloudflare, y: below, w: W.cloudflare + 18, h: 62, members: [...callers].sort() });
    for (const [to, ports] of direct) {
      const n = nodes.get(to)!;
      const y1 = box.y + 31, y2 = n.y + H / 2 + 11, x1 = box.x + box.w, x2 = n.x;
      edges.push({ id: `direct:${to}`, from: OUTSIDE, to, kind: "direct", rate: null, health: NO_HEALTH, how: [...ports].join(", "), d: x2 === X.service ? `M${x1} ${y1}C${x2 - 90} ${y1} ${x2 - 150} ${y2} ${x2} ${y2}` : `M${x1} ${y1}C${x2 - 200} ${y1} ${x2 - 60} ${n.y + H + 4} ${x2 + 20} ${n.y + H}` });
    }
    below += 62;
  }

  const w = gutter + Math.min(lane, 8) * 7 + 12;
  for (const f of frames) if (!f.w) f.w = w - f.x;
  return { nodes, edges, frames, w: w + 12, h: Math.max(top, below + 16), noFile: model.nodes.filter((n) => !n.file).map((n) => n.name) };
}

/** What a selected box lights up: the way its traffic comes in from the visitors, and everything it links to. */
export function pathOf(t: Topology, id: string, shown: (e: TopoEdge) => boolean): { nodes: Set<string>; edges: Set<string> } {
  const on = new Set([id]), lit = new Set<string>();
  const back = (to: string): void => {
    for (const e of t.edges) {
      if (e.to !== to || e.kind !== "traffic" || lit.has(e.id)) continue;
      lit.add(e.id);
      on.add(e.from);
      back(e.from);
    }
  };
  back(id);
  for (const e of t.edges) {
    if (shown(e) && (e.from === id || e.to === id)) {
      lit.add(e.id);
      on.add(e.from).add(e.to);
    }
  }
  return { nodes: on, edges: lit };
}
