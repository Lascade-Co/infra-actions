// Cloudflare API v4, the device settings a staging address needs: the posture checks (is a device on
// our WARP?) and the include list of the default device profile (which names go through WARP).
//
// The list has one write, and it replaces everything. So nothing is sent from the plan's picture: a
// change reads the list, alters only entries with the tool's description, writes it back and reads it
// again. Nobody should edit the list by hand while an apply runs.

import { lc } from "./bodies.js";
import type { CfClient } from "./client.js";

export interface PostureCheck {
  id: string;
  type: string;
  name?: string;
}

/** One entry of the include list: an address or a host. Fields the tool doesn't know are sent back as read. */
export interface IncludeEntry {
  address?: string;
  host?: string;
  description?: string | null;
  [k: string]: unknown;
}

export const hasHost = (list: readonly IncludeEntry[], host: string): boolean => list.some((e) => lc(e.host) === lc(host));

const sameEntry = (a: IncludeEntry, b: IncludeEntry): boolean => lc(a.host) === lc(b.host) && lc(a.address) === lc(b.address) && (a.description ?? "") === (b.description ?? "");

/** The hosts added at the end, but for those the list has already, whoever wrote them. */
export const withHosts = (list: readonly IncludeEntry[], hosts: readonly string[], description: string): IncludeEntry[] => [
  ...list,
  ...hosts.filter((h) => !hasHost(list, h)).map((host) => ({ host, description })),
];

/** Without the entries for these hosts that have the description; anyone else's stay. */
export const withoutHosts = (list: readonly IncludeEntry[], hosts: readonly string[], description: string): IncludeEntry[] =>
  list.filter((e) => e.description !== description || !hosts.some((h) => lc(h) === lc(e.host)));

export class DevicesClient {
  private readonly acct: string;

  constructor(
    private readonly cf: CfClient,
    accountId: string,
  ) {
    this.acct = `/accounts/${accountId}/devices`;
  }

  listPostureChecks(): Promise<PostureCheck[]> {
    return this.cf.getAll<PostureCheck>(`${this.acct}/posture`);
  }

  listInclude(): Promise<IncludeEntry[]> {
    return this.cf.getAll<IncludeEntry>(`${this.acct}/policy/include`);
  }

  /** `change` gets the list as it is now. Makes no write when it changes nothing. */
  async changeInclude(change: (list: readonly IncludeEntry[]) => IncludeEntry[]): Promise<void> {
    const before = await this.listInclude();
    // Never the case on a working profile, and writing from it would leave only the tool's own entries.
    if (!before.length) throw new Error("the WARP include list reads as empty; refusing to replace it");
    const next = change(before);
    if (next.length === before.length && next.every((e, i) => e === before[i])) return;
    await this.cf.api.request("PUT", `${this.acct}/policy/include`, { body: next });
    const rest = [...(await this.listInclude())];
    const lost = next.filter((e) => {
      const i = rest.findIndex((r) => sameEntry(r, e));
      if (i >= 0) rest.splice(i, 1);
      return i < 0;
    });
    const back = before.filter((e) => !next.includes(e) && rest.some((r) => sameEntry(r, e)));
    if (lost.length || back.length) {
      throw new Error(`the WARP include list is not what was written (${lost.length} entries missing, ${back.length} back again); someone may have changed it at the same time, so check it in Cloudflare`);
    }
  }
}
