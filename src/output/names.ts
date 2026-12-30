// How the plan speaks of servers, people and addresses: short names a reviewer knows, from what the run already read.
import { KNOWN_AFTER_CREATE } from "../core/constants.js";
import type { PlanOp } from "../core/plan.js";
import { comingWorker } from "../core/who.js";
import type { ReportNames } from "../core/report.js";

export const EVERYONE = "Everyone";
const WORLD = new Set(["0.0.0.0/0", "::/0"]);
/** DigitalOcean's regions, by the city people say. */
const CITY: Record<string, string> = {
  nyc: "New York", sfo: "San Francisco", ams: "Amsterdam", sgp: "Singapore", lon: "London", fra: "Frankfurt", tor: "Toronto", blr: "Bangalore", syd: "Sydney", atl: "Atlanta", ric: "Richmond",
};

/** "A", "A and B", "A, B and C". */
export const and = (xs: readonly string[]): string => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
/** At most n of them, then how many more. */
export const few = (xs: readonly string[], n = 4): string => (xs.length <= n + 1 ? and(xs) : `${xs.slice(0, n).join(", ")} and ${xs.length - n} more`);
/** Servers by name, for a title: all of them up to five, else four and how many more. */
export const fewServers = (xs: readonly string[]): string => few(xs) + (xs.length > 5 ? " servers" : "");
export const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** "shop.example.com" -> "shop". */
const brief = (name: string): string => name.split(".").slice(0, -2).join(".");

export class Names {
  readonly #short = new Map<string, string>();
  readonly #address = new Map<string, string>();
  readonly #id = new Map<number, string>();
  readonly #person = new Map<string, string>();
  /** How many servers read the same without their domain. */
  readonly #seen = new Map<string, number>();
  readonly #tokens: ReadonlyMap<string, string>;
  readonly #workers = new Map<string, string>();
  readonly #staffPolicy: string | undefined;

  constructor(ops: readonly PlanOp[], known: ReportNames | undefined) {
    const droplets = new Set([...(known?.droplets.map((d) => d.name) ?? []), ...ops.flatMap((op) => op.droplet ?? [])]);
    const seen = this.#seen;
    for (const d of droplets) seen.set(brief(d), (seen.get(brief(d)) ?? 0) + 1);
    // A short name only where it can't mean two servers.
    for (const d of droplets) this.#short.set(d, brief(d) && seen.get(brief(d)) === 1 ? brief(d) : d);
    for (const d of known?.droplets ?? []) {
      if (d.id !== undefined) this.#id.set(d.id, d.name);
      for (const ip of [d.privateIp, d.publicIp]) if (ip) this.#address.set(ip, d.name);
    }
    this.#staffPolicy = known?.staffPolicy?.trim().toLowerCase();
    this.#tokens = new Map(Object.entries(known?.tokens ?? {}).map(([id, name]) => [id.toLowerCase(), name]));
    this.#addWorkers(ops, known);
  }

  /** A staging Worker's key that goes is known by the op that takes it away. */
  #addWorkers(ops: readonly PlanOp[], known: ReportNames | undefined): void {
    for (const [id, name] of Object.entries(known?.workers ?? {})) this.#workers.set(id.toLowerCase(), name);
    for (const op of ops) if (op.kind === "worker-key" && op.ids?.id) this.#workers.set(op.ids.id.toLowerCase(), op.ids.replaced ?? op.key);
  }

  server(name: string): string {
    return this.#short.get(name) ?? (this.#seen.has(brief(name)) ? name : brief(name) || name);
  }
  serverById(id: unknown): string {
    if (id === KNOWN_AFTER_CREATE) return "the new server";
    const name = this.#id.get(Number(id));
    return name ? this.server(name) : `server ${String(id)}`;
  }
  /** asha.k@example.com -> "Asha K". Two people who'd read the same keep their addresses. */
  person(email: string): string {
    const name = email.split("@")[0]!.split(/[._]+/).filter(Boolean).map(cap).join(" ") || email;
    const owner = this.#person.get(name);
    if (owner === undefined) this.#person.set(name, email);
    return owner === undefined || owner === email ? name : email;
  }
  token(id: unknown): string {
    const worker = comingWorker(String(id)) ?? this.#workers.get(String(id).toLowerCase());
    if (worker) return `Worker ${worker}`;
    const name = this.#tokens.get(String(id).toLowerCase());
    return name ? `${name} token` : "a service token";
  }
  /** A reusable Access policy, which the plan holds only by its id. */
  policy(id: unknown): string {
    return this.#staffPolicy && String(id).toLowerCase() === this.#staffPolicy ? "Staff" : "a shared access rule";
  }
  /** An address or range in a rule: the server it belongs to, everyone, or itself. */
  address(cidr: string): string {
    if (WORLD.has(cidr)) return EVERYONE;
    if (cidr.endsWith(".cfargotunnel.com")) return "the region's tunnel";
    // "worker.example.com private IP (known after create)": a server this same merge creates.
    if (cidr.includes(KNOWN_AFTER_CREATE)) return cidr.includes(" ") && !cidr.startsWith(KNOWN_AFTER_CREATE) ? this.server(cidr.split(" ")[0]!) : "the new server";
    const name = this.#address.get(cidr.replace(/\/(32|128)$/, ""));
    return name ? this.server(name) : cidr.replace(/\/(32|128)$/, "");
  }
  isServer(label: string): boolean {
    return [...this.#short.values()].includes(label);
  }
  /** Where a tunnel route leads: "http://10.0.0.11:80" -> "shop", with the port when it isn't a site's usual one. */
  service(url: string, droplet?: string): string {
    const fixed = /^http_status:(\d+)$/.exec(url)?.[1];
    if (fixed) return `a fixed ${fixed} answer`;
    const m = /^(\w+):\/\/([^/:]+)(?::(\d+))?/.exec(url);
    if (!m) return url || "nothing";
    const port = m[3] && !["80", "443"].includes(m[3]) ? `, port ${m[3]}` : "";
    return `${m[2]!.includes(KNOWN_AFTER_CREATE) && droplet ? this.server(droplet) : this.address(m[2]!)}${port}`;
  }
}

/** "s-2vcpu-4gb" -> "2 CPUs, 4 GB"; anything else as it is. */
export function sizeText(slug: string): string {
  const m = /(\d+)vcpu-(\d+)(gb|mb)/.exec(slug);
  return m ? `${m[1]} CPU${m[1] === "1" ? "" : "s"}, ${m[2]} ${m[3]!.toUpperCase()}` : slug;
}
export function regionText(slug: string): string {
  const city = CITY[slug.replace(/\d+$/, "")];
  return city ? `${city} (${slug})` : slug;
}
/** "ubuntu-24-04-x64" -> "Ubuntu 24.04". */
export const imageText = (slug: string): string => {
  const m = /^([a-z]+)-(\d+)-(\d+)-x64$/.exec(slug);
  return m ? `${cap(m[1]!)} ${m[2]}.${m[3]}` : slug;
};
