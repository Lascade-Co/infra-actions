// The droplet snapshot: a JSON file (snapshot.json) listing every DigitalOcean droplet, written
// to a branch of the infra repo for a staff UI. This module is pure (no Node-only imports) so
// the UI can import its types.

import type { ObservedDroplet } from "../core/observed.js";

export const SNAPSHOT_FILE = "snapshot.json";
export const SNAPSHOT_VERSION = 1;

export interface SnapshotDroplet {
  id: number;
  name: string;
  region: string;
  private_ipv4: string | null;
  public_ipv4: string | null;
  size: string | null;
  /** Sorted. */
  tags: string[];
  /** A droplet file has this name. */
  managed: boolean;
}

export interface Snapshot {
  version: 1;
  /** ISO time of the run that wrote it (it's written only when droplets change). */
  taken_at: string;
  infra_commit: string | null;
  /** Sorted by name, then id. */
  droplets: SnapshotDroplet[];
}

export function buildSnapshot(
  observed: readonly ObservedDroplet[],
  fileNames: ReadonlySet<string>,
  at: { takenAt: string; infraCommit?: string },
): Snapshot {
  const droplets = observed
    .map(
      (d): SnapshotDroplet => ({
        id: d.id,
        name: d.name,
        region: d.region,
        private_ipv4: d.privateIpv4 ?? null,
        public_ipv4: d.publicIpv4 ?? null,
        size: d.sizeSlug ?? null,
        tags: [...d.tags].sort(),
        managed: fileNames.has(d.name),
      }),
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id));
  return { version: SNAPSHOT_VERSION, taken_at: at.takenAt, infra_commit: at.infraCommit ?? null, droplets };
}

export function renderSnapshot(s: Snapshot): string {
  return JSON.stringify(s, null, 2) + "\n";
}

/** undefined when the text isn't JSON, isn't version 1 or has no droplets array (droplets themselves aren't checked). */
export function parseSnapshot(text: string): Snapshot | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as { version?: unknown; droplets?: unknown };
  if (v.version !== SNAPSHOT_VERSION || !Array.isArray(v.droplets)) return undefined;
  return value as Snapshot;
}

/** Compares droplets only; safe because buildSnapshot fixes the key order and sorting. */
export function sameDroplets(a: Snapshot, b: Snapshot): boolean {
  return JSON.stringify(a.droplets) === JSON.stringify(b.droplets);
}
