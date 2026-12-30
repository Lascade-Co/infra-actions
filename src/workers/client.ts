// Cloudflare API v4, the Workers endpoints, over cloudflare/client.ts. Domains and scripts take no
// paging parameters: one request returns them all.
//
// Every read here is strict: hostnames are detached and logins deleted from what these lists say, so
// an empty or cut-short response must never read as "none".

import type { CfClient } from "../cloudflare/client.js";
import type { DnsRecord } from "../cloudflare/types.js";
import { ApiError } from "../core/http.js";
import type { WorkerDomain } from "./observe.js";

export interface ApiWorker {
  id: string;
  name: string;
  /** When it was last deployed; null when it never was, so it has no code. */
  deployed_on?: string | null;
  /** url is there even when the workers.dev address is off. */
  subdomain?: { enabled: boolean; previews_enabled: boolean; url?: string };
}

export interface ApiScript {
  /** The Worker's name (not its id). */
  id: string;
  routes?: Array<{ pattern: string }> | null;
}

export class WorkersClient {
  private readonly acct: string;

  constructor(
    private readonly cf: CfClient,
    accountId: string,
  ) {
    this.acct = `/accounts/${accountId}`;
  }

  listWorkers(): Promise<ApiWorker[]> {
    return this.cf.listAll<ApiWorker>(`${this.acct}/workers/workers`, {}, 100, true);
  }
  listScripts(): Promise<ApiScript[]> {
    return this.cf.getAll<ApiScript>(`${this.acct}/workers/scripts`);
  }
  listDomains(): Promise<WorkerDomain[]> {
    return this.cf.getAll<WorkerDomain>(`${this.acct}/workers/domains`);
  }
  /** The zone's records of exactly this name, of every type. */
  listRecords(zoneId: string, name: string): Promise<DnsRecord[]> {
    return this.cf.getAll<DnsRecord>(`/zones/${zoneId}/dns_records`, { "name.exact": name });
  }
  /** The zone's records of every name under this one, of every type. */
  listRecordsUnder(zoneId: string, name: string): Promise<DnsRecord[]> {
    return this.cf.listAll<DnsRecord>(`/zones/${zoneId}/dns_records`, { "name.endswith": `.${name}` }, 1000, true);
  }
  /** per_page is at most 10 here. */
  listPagesProjects(): Promise<Array<{ name: string }>> {
    return this.cf.listAll<{ name: string }>(`${this.acct}/pages/projects`, {}, 10, true);
  }

  // The writes below take CF_WORKERS_TOKEN: apply.ts builds a client of its own for them.

  /** Creates only: throws when the name exists by now, so no Worker's settings or code are ever replaced. */
  async createWorker(body: { name: string }): Promise<string> {
    const found = await this.cf.api.get(`${this.acct}/workers/workers/${body.name}`).catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 404) return undefined;
      throw e;
    });
    if (found) throw new Error(`Worker ${body.name} exists since the plan; it is left as it is`);
    const { result } = await this.cf.api.request<{ result?: ApiWorker }>("POST", `${this.acct}/workers/workers`, { body });
    if (!result?.id) throw new Error("cloudflare: the new Worker has no id");
    if (result.deployed_on) throw new Error(`Worker ${body.name} has been deployed already; its code is not replaced`);
    return result.id;
  }
  /** Throws unless Cloudflare still says the Worker was never deployed. */
  async assertNeverDeployed(id: string): Promise<void> {
    const { result } = await this.cf.api.get<{ result?: ApiWorker }>(`${this.acct}/workers/workers/${id}`);
    if (result?.deployed_on !== null) throw new Error("the Worker has been deployed since the plan; its code is not replaced");
  }
  /** Uploads the version and deploys it. Only for a Worker without code: just made, or never deployed. */
  async deployVersion(id: string, version: unknown): Promise<void> {
    await this.cf.api.request("POST", `${this.acct}/workers/workers/${id}/versions`, { query: { deploy: true }, body: version });
  }

  /** Attaches, or changes what is attached; 409 for another Worker's hostname without override_existing_origin. */
  async putDomain(body: unknown): Promise<void> {
    await this.cf.api.request("PUT", `${this.acct}/workers/domains`, { body });
  }
  /** Detaches; the DNS record Cloudflare made for the domain goes with it. */
  async deleteDomain(id: string): Promise<void> {
    await this.cf.api.request("DELETE", `${this.acct}/workers/domains/${id}`);
  }
}
