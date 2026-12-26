// What this Worker knows about the account, read from the files baked into its own build. That keeps hostnames and
// ids out of this public repo, and gives every name a caller may ask about an allowlist.
import { parse } from "yaml";

export interface Site {
  teamDomain: string;
  emailDomain: string;
  accountId: string;
  infraRepo: string;
  oneuptime: { url: string; projectId: string } | null;
  /** Every droplet known from a file or the snapshot -> its DigitalOcean id, null when the snapshot lacks it. */
  droplets: ReadonlyMap<string, number | null>;
  workers: ReadonlySet<string>;
}

export interface BakedData {
  files: Record<string, string>;
  snapshot: { droplets: Array<{ id: number; name: string }> } | null;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const part = (v: unknown, key: string): Record<string, unknown> => {
  const p = (v as Record<string, unknown> | null)?.[key];
  return p && typeof p === "object" ? (p as Record<string, unknown>) : {};
};

export function readSite(data: BakedData): Site {
  const account: unknown = parse(data.files["account.yaml"] ?? "");
  const cloudflare = part(account, "cloudflare");
  const oneuptime = part(account, "oneuptime");
  const droplets = new Map<string, number | null>();
  const workers = new Set<string>();
  for (const path of Object.keys(data.files)) {
    const m = /^(droplets|workers)\/([^/]+)\.yaml$/.exec(path);
    if (m) m[1] === "workers" ? workers.add(m[2]!) : droplets.set(m[2]!, null);
  }
  for (const d of data.snapshot?.droplets ?? []) if (droplets.get(d.name) == null) droplets.set(d.name, d.id);
  const url = text(oneuptime.url).replace(/\/+$/, "");
  return {
    teamDomain: text(cloudflare.team_domain).replace(/\/+$/, ""),
    emailDomain: text((account as Record<string, unknown> | null)?.email_domain).toLowerCase(),
    accountId: text(cloudflare.account_id),
    infraRepo: text(part(account, "github").infra_repo),
    oneuptime: url ? { url, projectId: text(oneuptime.project_id) } : null,
    droplets,
    workers,
  };
}
