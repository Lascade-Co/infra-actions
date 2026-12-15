// What the droplet files declare, as a graph: who calls whom, and which ports each droplet has open
// to which callers. Everything here is from the files (plus the snapshot's droplet list), not live
// traffic. Ported from the approved map prototype.

import type { AccessRule, AccountConfig, DropletFile, InfraConfig } from "../../../src/core/model.js";
import { desiredMonitors, desiredWeb } from "../../../src/core/desired.js";
import { formatPort, formatWho, parseWhoList } from "../../../src/core/values.js";
import type { Snapshot, SnapshotDroplet } from "../../../src/snapshot/index.js";

export type CallerKind = "droplet" | "ip" | "tunnel" | "site" | "ssh" | "swarm" | "health";
export interface Caller {
  kind: CallerKind;
  name: string;
  note?: string;
  known?: boolean;
  peers?: string[];
}
export interface Edge {
  from: string;
  to: string;
  ports: string[];
  note?: string;
  known: boolean;
}
/**
 * A droplet caller (`droplet:<name>` in the site's web.access): the caller may call the site's paths
 * through Cloudflare, by its public address. Not a firewall rule: the traffic reaches the site through
 * its tunnel, so it never shows in inboundByPort or the port verdicts.
 */
export interface WebEdge {
  /** The caller. */
  from: string;
  /** The site's droplet. */
  to: string;
  /** The web.access paths that name the caller, in file order, once each. */
  paths: string[];
  /** The caller has a droplet file. */
  known: boolean;
}
export interface MapNode {
  name: string;
  file?: DropletFile;
  snap?: SnapshotDroplet;
  region: string | null;
  managed: boolean;
}
export interface MapModel {
  nodes: MapNode[];
  edges: Edge[];
  /** Droplet callers of each site, one per caller and site. Kept out of edges. */
  webEdges: WebEdge[];
  /** Swarm cluster -> member names, managers first, then by name. */
  clusters: Map<string, string[]>;
}

/** The droplet callers a web.access names, each with its paths in file order (once each), in order of first mention. */
export function dropletCallers(access: ReadonlyArray<Pick<AccessRule, "path" | "who">>): Array<{ name: string; paths: string[] }> {
  const out: Array<{ name: string; paths: string[] }> = [];
  for (const r of access) {
    for (const w of parseWhoList(r.who)) {
      if (w.kind !== "droplet") continue;
      let c = out.find((x) => x.name === w.name);
      if (!c) out.push((c = { name: w.name, paths: [] }));
      if (!c.paths.includes(r.path)) c.paths.push(r.path);
    }
  }
  return out;
}

export function buildMap(config: InfraConfig, snapshot: Snapshot | null): MapModel {
  const files = new Map(config.droplets.map((e) => [e.file.name, e.file]));
  const edges: Edge[] = [];
  const webEdges: WebEdge[] = [];
  for (const { file } of config.droplets) {
    for (const a of file.allow.droplet) {
      edges.push({ from: a.from, to: file.name, ports: a.ports.map(formatPort), note: a.note, known: files.has(a.from) });
    }
    for (const c of dropletCallers(file.web?.access ?? [])) webEdges.push({ from: c.name, to: file.name, paths: c.paths, known: files.has(c.name) });
  }

  const clusters = new Map<string, string[]>();
  for (const { file } of config.droplets) {
    if (!file.swarm) continue;
    const m = clusters.get(file.swarm.cluster) ?? [];
    m.push(file.name);
    clusters.set(file.swarm.cluster, m);
  }
  const isManager = (n: string): number => (files.get(n)!.swarm!.role === "manager" ? 0 : 1);
  for (const m of clusters.values()) m.sort((a, b) => isManager(a) - isManager(b) || (a < b ? -1 : a > b ? 1 : 0));

  const snaps = new Map<string, SnapshotDroplet>();
  for (const s of snapshot?.droplets ?? []) if (!snaps.has(s.name)) snaps.set(s.name, s);

  const regionOf = (file: DropletFile, snap?: SnapshotDroplet): string | null => {
    if (snap) return snap.region;
    const regions = config.account.digitalocean.regions;
    if (file.env) return regions[file.env];
    // No env: a swarm member with one places the whole cluster, as the prototype did.
    if (file.swarm) {
      for (const n of clusters.get(file.swarm.cluster) ?? []) {
        const env = files.get(n)?.env;
        if (env) return regions[env];
      }
    }
    return null;
  };

  const nodes: MapNode[] = [];
  for (const { file } of config.droplets) {
    const snap = snaps.get(file.name);
    nodes.push({ name: file.name, file, snap, region: regionOf(file, snap), managed: true });
  }
  for (const [name, snap] of snaps) if (!files.has(name)) nodes.push({ name, snap, region: snap.region, managed: false });
  nodes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { nodes, edges, webEdges, clusters };
}

const fileOf = (m: MapModel, name: string): DropletFile | undefined => m.nodes.find((n) => n.name === name)?.file;

/** The port the site's origin listens on: from web.origin, default https://{ip}:443. */
function originPort(file: DropletFile): string {
  const origin = desiredWeb(file)!.origin;
  const m = origin.match(/:(\d+)(?:\/|$)/);
  return `${m ? m[1] : origin.startsWith("https") ? "443" : "80"}/tcp`;
}

const hasFile = (m: MapModel, name: string): boolean => m.nodes.some((n) => n.name === name && n.file);

/** "8000-8010/tcp" or "22/tcp" (as formatPort writes them) -> the range and protocol. */
function portRange(key: string): { from: number; to: number; protocol: string } {
  const [ports = "", protocol = ""] = key.split("/");
  const [from = NaN, to = from] = ports.split("-").map(Number);
  return { from, to, protocol };
}

const portOrder = (p: string): number => parseInt(p, 10) + (p.endsWith("/udp") ? 0.5 : 0);

/** Open ports of a droplet and who is declared to use each, sorted by port number, udp after tcp. */
export function inboundByPort(m: MapModel, name: string): Array<[port: string, callers: Caller[]]> {
  const file = fileOf(m, name);
  if (!file) return [];
  const P = new Map<string, Caller[]>();
  const add = (p: string, c: Caller): void => {
    const l = P.get(p) ?? [];
    l.push(c);
    P.set(p, l);
  };
  for (const a of file.allow.droplet) {
    for (const p of a.ports) add(formatPort(p), { kind: "droplet", name: a.from, note: a.note, known: hasFile(m, a.from) });
  }
  for (const a of file.allow.ip) for (const p of a.ports) add(formatPort(p), { kind: "ip", name: a.from, note: a.note });
  for (const a of file.allow.tunnel) add(formatPort(a.port), { kind: "tunnel", name: a.route ?? "WARP (private address)", note: a.who.map(formatWho).join(", ") });
  const web = desiredWeb(file);
  if (web) {
    add(originPort(file), {
      kind: "site",
      name: "Cloudflare tunnel → site",
      note: file.web!.access.map((r) => `${r.path} ${r.who.join(", ")}`).join(" · "),
    });
  }
  add("22/tcp", { kind: "ssh", name: "Cloudflare SSH", note: file.ssh.join(", ") });
  // health: is checked by the region's OneUptime probe on the private IP, over tcp either way.
  if (file.health) add(`${file.health.port}/tcp`, { kind: "health", name: "OneUptime health probe", note: `${file.health.type} ${file.health.raw}` });
  if (file.swarm) {
    const peers = (m.clusters.get(file.swarm.cluster) ?? []).filter((n) => n !== name);
    if (file.swarm.role === "manager") add("2377/tcp", { kind: "swarm", name: `swarm ${file.swarm.cluster} members`, peers });
    for (const p of ["7946/tcp", "7946/udp", "4789/udp"]) add(p, { kind: "swarm", name: `swarm ${file.swarm.cluster} peers`, peers });
  }
  // A row (one port or a range) also lists the callers of every other row it overlaps on the same
  // protocol: a range under each port it covers, and each port and overlapping range under a range.
  // Only each row's own callers are passed on, so a range never inherits a port it doesn't contain.
  const rows = [...P].map(([key, own]) => ({ key, own: [...own], ...portRange(key) }));
  for (const r of rows) {
    const list = P.get(r.key)!;
    for (const o of rows) {
      if (o === r || o.protocol !== r.protocol || o.to < r.from || r.to < o.from) continue;
      for (const c of o.own) if (!list.includes(c)) list.push(c);
    }
  }
  return [...P.entries()].sort((a, b) => portOrder(a[0]) - portOrder(b[0]));
}

/** Droplet-to-droplet rules where this droplet is the caller. */
export function outbound(m: MapModel, name: string): Edge[] {
  return m.edges.filter((e) => e.from === name);
}

/** Sites this droplet calls through Cloudflare (another site's droplet: entry names it), itself left out. */
export function webOutbound(m: MapModel, name: string): WebEdge[] {
  return m.webEdges.filter((e) => e.from === name && e.to !== name);
}

/** Droplet callers of this droplet's site (its own web.access droplet: entries), itself left out. */
export function webInbound(m: MapModel, name: string): WebEdge[] {
  return m.webEdges.filter((e) => e.to === name && e.from !== name);
}

/**
 * Nothing the files declare reaches this droplet but SSH: no site, no health probe, no swarm, no allow
 * entry, and no other droplet or site it calls (allow.droplet or a droplet caller in web.access). From
 * the files, not live traffic. A droplet with no file has nothing declared either way, so it is never reported.
 */
export function nothingReachesIt(m: MapModel, name: string): boolean {
  const f = fileOf(m, name);
  if (!f) return false;
  return (
    !f.web &&
    !f.health &&
    !f.swarm &&
    !f.allow.droplet.length &&
    !f.allow.ip.length &&
    !f.allow.tunnel.length &&
    outbound(m, name).length === 0 &&
    webOutbound(m, name).length === 0
  );
}

const SYSTEM: readonly CallerKind[] = ["site", "ssh", "swarm", "health"];

/** What to do about one port, from its callers. */
export function portVerdict(callers: Caller[]): { keep: boolean; text: string } {
  const sys = callers.filter((c) => SYSTEM.includes(c.kind));
  const ext = callers.filter((c) => !SYSTEM.includes(c.kind));
  if (sys.length) {
    const extra = ext.length ? `, plus ${ext.length} declared caller${ext.length > 1 ? "s" : ""}` : "";
    return { keep: true, text: `Keep this port open. ${sys.map((s) => s.name).join(" and ")} use it${extra}.` };
  }
  const n = ext.length;
  return {
    keep: false,
    text: `${n} declared caller${n === 1 ? "" : "s"} on this port. Remove ${n === 1 ? "that entry" : "those entries"} from the allow: list first; then nothing in the files needs the port. Check live traffic before closing it.`,
  };
}

/** Monitored paths (or the health: entry) and who is alerted; owners expanded through groups, null when not set. */
export function alerts(file: DropletFile, account: AccountConfig): { checks: string[]; owners: string[] | null } {
  const checks = desiredMonitors(file, desiredWeb(file)).map((mon) => `${mon.hostname}${mon.path}`);
  if (file.health) checks.push(file.health.raw);
  const owners = file.owners ? [...new Set(file.owners.flatMap((w) => account.groups[w] ?? [w]))] : null;
  return { checks, owners };
}
