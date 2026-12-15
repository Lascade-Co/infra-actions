// Where everything sits on the map (Zones layout), in world units. Pure: no DOM.
// Ported from the approved prototype's flow packing: per zone, swarm clusters first, then loose
// droplets grouped by env; zones side by side (landscape) or stacked (portrait).

import { ENV_NAMES, type AccountConfig, type EnvName } from "../../../src/core/model.js";
import { inboundByPort, type Edge, type MapModel, type MapNode, type WebEdge } from "../model/graph";
import { shortName } from "../names";

export const NODE_H = 28;
const CHAR_W = 6.95;
const PAD = 22;
const GAP = 14;
const HEAD = 58;
const ENV_GAP = 22;

export type ZoneKind = "region" | "nofile" | "noenv";
export interface Zone {
  key: string;
  title: string;
  subtitle: string;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: ZoneKind;
}
export interface ClusterBox {
  cluster: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
/** Centre of a card, and its width (its height is NODE_H). */
export interface Pos {
  x: number;
  y: number;
  w: number;
}
export interface Layout {
  pos: Map<string, Pos>;
  zones: Zone[];
  clusters: ClusterBox[];
}

/** What a card shows: short name, outside-IP count, and whether the "env not set" dot is drawn. */
export interface Card {
  label: string;
  /** e.g. "ip·2", or "" */
  extra: string;
  envNotSet: boolean;
  w: number;
}

export function card(n: MapNode, account: AccountConfig): Card {
  const label = shortName(n.name, account);
  const ips = n.file?.allow.ip.length ?? 0;
  const extra = ips ? `ip·${ips}` : "";
  const envNotSet = !!n.file && !n.file.env;
  const w = Math.round(30 + label.length * CHAR_W + (extra ? (extra.length + 1) * 6.1 + 4 : 0) + (envNotSet ? 10 : 0));
  return { label, extra, envNotSet, w };
}
/** x of the outside-IP count, from the card's left edge. */
export const extraX = (c: Card): number => 23 + c.label.length * CHAR_W + 4;

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

function zoneKey(n: MapNode): string {
  if (!n.managed) return "nofile";
  return n.region ?? "noenv";
}

export function layoutZones(m: MapModel, account: AccountConfig, portrait: boolean): Layout {
  const baseW = portrait ? 620 : 760;
  const cards = new Map(m.nodes.map((n) => [n.name, card(n, account)]));
  const envRegions = Object.entries(account.digitalocean.regions) as Array<[EnvName, string]>;

  const members = new Map<string, MapNode[]>();
  for (const n of m.nodes) {
    const k = zoneKey(n);
    if (!members.has(k)) members.set(k, []);
    members.get(k)!.push(n);
  }
  const mapped = [...new Set(envRegions.map(([, r]) => r))];
  const regions = [...members.keys()].filter((k) => k !== "nofile" && k !== "noenv");
  const order = [
    ...mapped.filter((r) => members.has(r)),
    ...regions.filter((r) => !mapped.includes(r)).sort(),
    ...["noenv", "nofile"].filter((k) => members.has(k)),
  ];

  const pos = new Map<string, Pos>();
  const zones: Zone[] = [];
  const clusters: ClusterBox[] = [];
  let ox = 0;
  let oy = 0;
  for (const key of order) {
    const inZone = members.get(key)!;
    const inZoneNames = new Set(inZone.map((n) => n.name));
    type Item = { cluster: string; names: string[]; w: number; h: number } | { node: MapNode; w: number; h: number };
    const items: Item[] = [];
    const seen = new Set<string>();
    for (const [cluster, names] of m.clusters) {
      const here = names.filter((n) => inZoneNames.has(n));
      if (!here.length) continue;
      here.forEach((n) => seen.add(n));
      items.push({ cluster, names: here, w: Math.max(...here.map((n) => cards.get(n)!.w)) + 24, h: 30 + here.length * (NODE_H + 8) + 4 });
    }
    const envRank = (n: MapNode): number => (n.file?.env ? ENV_NAMES.indexOf(n.file.env) : ENV_NAMES.length);
    const loose = inZone
      .filter((n) => !seen.has(n.name))
      .sort((a, b) => envRank(a) - envRank(b) || (b.file?.web ? 1 : 0) - (a.file?.web ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const node of loose) items.push({ node, w: cards.get(node.name)!.w, h: NODE_H });

    const zw = Math.max(baseW, ...items.map((it) => it.w + PAD * 2));
    let x = PAD;
    let y = HEAD;
    let rowH = 0;
    let lastEnv: number | undefined;
    for (const it of items) {
      if ("node" in it) {
        const env = envRank(it.node);
        // Loose droplets of a different env start a new row.
        if (lastEnv !== undefined && env !== lastEnv && x > PAD) {
          x = PAD;
          y += rowH + ENV_GAP;
          rowH = 0;
        }
        lastEnv = env;
      }
      if (x + it.w > zw - PAD && x > PAD) {
        x = PAD;
        y += rowH + GAP;
        rowH = 0;
      }
      if ("cluster" in it) {
        clusters.push({ cluster: it.cluster, x: ox + x, y: oy + y, w: it.w, h: it.h });
        it.names.forEach((n, i) => {
          const w = cards.get(n)!.w;
          pos.set(n, { x: ox + x + 12 + w / 2, y: oy + y + 30 + i * (NODE_H + 8) + NODE_H / 2, w });
        });
      } else {
        pos.set(it.node.name, { x: ox + x + it.w / 2, y: oy + y + NODE_H / 2, w: it.w });
      }
      x += it.w + GAP;
      rowH = Math.max(rowH, it.h);
    }
    const h = y + rowH + PAD;
    zones.push({ key, ...zoneText(key, inZone.length, envRegions), x: ox, y: oy, w: zw, h });
    if (portrait) oy += h + 50;
    else ox += zw + 60;
  }
  return { pos, zones, clusters };
}

function zoneText(key: string, count: number, envRegions: Array<[EnvName, string]>): Pick<Zone, "title" | "subtitle" | "kind"> {
  const n = plural(count, "droplet");
  if (key === "nofile") return { kind: "nofile", title: "No file", subtitle: `${n} · in DigitalOcean with no droplet file; Adopt one to manage it` };
  if (key === "noenv") return { kind: "noenv", title: "env not set", subtitle: `${n} · region unknown from the files; set env to place these` };
  const envs = envRegions.filter(([, r]) => r === key).map(([e]) => e);
  const title = key.toUpperCase() + (envs.length ? ` · ${envs.join(" + ")}` : "");
  const subtitle = envs.length ? `${n} · new droplets with env: ${envs.join(" or ")} go here` : `${n} · no env maps to this region`;
  return { kind: "region", title, subtitle };
}

/**
 * What a selection lights up: the droplet, its callers (only those on `port` when set), its callees and
 * swarm peers. Droplet callers through Cloudflare (web edges) only when no port is picked: they never
 * come in through a port of the firewall.
 */
export interface Lit {
  nodes: Set<string>;
  /** Droplets the selection calls (drawn in the swarm colour). */
  out: Set<string>;
  edges: Edge[];
  web: WebEdge[];
}

export function lit(m: MapModel, sel: string, port: string | null): Lit {
  const nodes = new Set([sel]);
  const out = new Set<string>();
  const edges: Edge[] = [];
  const web: WebEdge[] = [];
  if (!port) {
    for (const e of m.webEdges) {
      if (e.from === e.to) continue;
      if (e.to === sel) {
        web.push(e);
        nodes.add(e.from);
      } else if (e.from === sel) {
        web.push(e);
        nodes.add(e.to);
        out.add(e.to);
      }
    }
    for (const e of m.edges) {
      if (e.to === sel) {
        edges.push(e);
        nodes.add(e.from);
      } else if (e.from === sel) {
        edges.push(e);
        nodes.add(e.to);
        out.add(e.to);
      }
    }
    const cluster = m.nodes.find((n) => n.name === sel)?.file?.swarm?.cluster;
    for (const p of cluster ? (m.clusters.get(cluster) ?? []) : []) nodes.add(p);
    return { nodes, out, edges, web };
  }
  const callers = inboundByPort(m, sel).find(([p]) => p === port)?.[1] ?? [];
  const from = new Set(callers.filter((c) => c.kind === "droplet").map((c) => c.name));
  for (const e of m.edges) if (e.to === sel && from.has(e.from)) edges.push(e);
  for (const n of from) nodes.add(n);
  for (const c of callers) for (const p of c.peers ?? []) nodes.add(p);
  return { nodes, out, edges, web };
}

/**
 * A gentle curve from the edge of card a to the edge of card b, and the label's anchor. `extra` deepens
 * the bend by a fixed amount: web edges use it, so they stay clear of a firewall edge between the same
 * two cards even when the cards are close.
 */
export function edgePath(a: Pos, b: Pos, extra = 0): { d: string; mx: number; my: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const bend = Math.min(60, len * 0.18) + extra;
  const c = { x: (a.x + b.x) / 2 - (dy / len) * bend, y: (a.y + b.y) / 2 + (dx / len) * bend };
  const clip = (p: Pos, ex: number, ey: number) => {
    const t = Math.min((p.w / 2 + 3) / Math.abs(ex || 1e-6), (NODE_H / 2 + 3) / Math.abs(ey || 1e-6), 0.5);
    return { x: p.x + ex * t, y: p.y + ey * t };
  };
  const s = clip(a, c.x - a.x, c.y - a.y);
  const t = clip(b, c.x - b.x, c.y - b.y);
  return { d: `M${s.x},${s.y} Q${c.x},${c.y} ${t.x},${t.y}`, mx: (s.x + 2 * c.x + t.x) / 4, my: (s.y + 2 * c.y + t.y) / 4 };
}
