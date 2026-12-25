// The monitored services and which droplets each covers, from the files: what the live numbers hang on.
import type { InfraConfig } from "../../../src/core/model.js";
import { resolveMonitoring } from "../../../src/monitoring/resolve.js";

export interface Service {
  /** As the live numbers name it: its root droplet, or the Worker. */
  name: string;
  kind: "droplet" | "worker";
  /** Droplets monitored as part of it, the root left out. */
  linked: string[];
}

export function servicesOf(config: InfraConfig): Service[] {
  const { nodes, workers } = resolveMonitoring(config);
  const byName = new Map<string, Service>();
  for (const { service } of nodes.values()) if (!byName.has(service)) byName.set(service, { name: service, kind: "droplet", linked: [] });
  for (const [droplet, { service }] of nodes) if (droplet !== service) byName.get(service)!.linked.push(droplet);
  return [...byName.values(), ...[...workers.keys()].map((name): Service => ({ name, kind: "worker", linked: [] }))];
}

/** The service a droplet's traffic and incidents are recorded under; undefined when nothing monitors it. */
export const serviceOf = (services: readonly Service[], droplet: string): Service | undefined =>
  services.find((s) => s.kind === "droplet" && (s.name === droplet || s.linked.includes(droplet)));
