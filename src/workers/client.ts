// Cloudflare API v4, the Workers endpoints, over cloudflare/client.ts. Domains and scripts take no
// paging parameters: one request returns them all.
//
// Every read here is strict: hostnames are detached and logins deleted from what these lists say, so
// an empty or cut-short response must never read as "none".

import type { CfClient } from "../cloudflare/client.js";
import type { DnsRecord } from "../cloudflare/types.js";
import type { WorkerDomain } from "./observe.js";

export interface ApiWorker {
  id: string;
  name: string;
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

  private async getAll<T>(path: string, query?: Record<string, string>): Promise<T[]> {
    const body = await this.cf.api.get<{ result?: T[] | null; result_info?: { total_count?: number } }>(path, query);
    const { result, result_info } = body;
    if (!Array.isArray(result)) throw new Error(`cloudflare GET ${path}: no result list; refusing a partial read`);
    const total = result_info?.total_count ?? 0;
    if (result.length < total) throw new Error(`cloudflare GET ${path}: ${result.length} of ${total} read; refusing a partial read`);
    return result;
  }

  listWorkers(): Promise<ApiWorker[]> {
    return this.cf.listAll<ApiWorker>(`${this.acct}/workers/workers`, {}, 100, true);
  }
  listScripts(): Promise<ApiScript[]> {
    return this.getAll<ApiScript>(`${this.acct}/workers/scripts`);
  }
  listDomains(): Promise<WorkerDomain[]> {
    return this.getAll<WorkerDomain>(`${this.acct}/workers/domains`);
  }
  /** The zone's records of exactly this name, of every type. */
  listRecords(zoneId: string, name: string): Promise<DnsRecord[]> {
    return this.getAll<DnsRecord>(`/zones/${zoneId}/dns_records`, { "name.exact": name });
  }
  /** per_page is at most 10 here. */
  listPagesProjects(): Promise<Array<{ name: string }>> {
    return this.cf.listAll<{ name: string }>(`${this.acct}/pages/projects`, {}, 10, true);
  }

  // The writes of custom domains take CF_WORKERS_TOKEN: apply.ts builds a client of its own for them.

  /** Attaches, or changes what is attached; 409 for another Worker's hostname without override_existing_origin. */
  async putDomain(body: unknown): Promise<void> {
    await this.cf.api.request("PUT", `${this.acct}/workers/domains`, { body });
  }
  /** Detaches; the DNS record Cloudflare made for the domain goes with it. */
  async deleteDomain(id: string): Promise<void> {
    await this.cf.api.request("DELETE", `${this.acct}/workers/domains/${id}`);
  }
}
