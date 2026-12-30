// Cloudflare API v4, the endpoints the Worker used (src/clients/cloudflare.ts there), over the
// shared ApiClient: a client built for a read-only run refuses every write before any request.

import { ApiClient, ApiError, type FetchFn } from "../core/http.js";
import type { AccessApp, AccessPolicy, DnsRecord, GatewayRule, InfraTarget, TunnelConfigDoc, TunnelConfiguration, WafRule, WafRuleset, Zone } from "./types.js";

export const CF_API_BASE = "https://api.cloudflare.com/client/v4";
/** The phase of a zone's WAF custom rules (decision 21). */
export const WAF_PHASE = "http_request_firewall_custom";
const MAX_PAGES = 100;

interface Envelope<T> {
  result?: T;
  result_info?: { total_pages?: number; total_count?: number };
}

export class CfClient {
  constructor(
    readonly api: ApiClient,
    private readonly accountId: string,
  ) {}

  static create(opts: { token: string; accountId: string; fetch: FetchFn; allowWrites: boolean }): CfClient {
    const api = new ApiClient({
      baseUrl: CF_API_BASE,
      headers: { Authorization: `Bearer ${opts.token}` },
      fetch: opts.fetch,
      allowWrites: opts.allowWrites,
      name: "cloudflare",
    });
    return new CfClient(api, opts.accountId);
  }

  private get acct() {
    return `/accounts/${this.accountId}`;
  }

  /**
   * Every page of a paged listing. Public for workers/client.ts, which reads `strict`: a page whose
   * result is not an array, or fewer items than total_count, throws instead of reading as the list.
   */
  async listAll<T>(path: string, query: Record<string, string>, perPage: number, strict = false): Promise<T[]> {
    const out: T[] = [];
    let total = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await this.api.get<Envelope<T[]>>(path, { ...query, per_page: perPage, page });
      if (strict && !Array.isArray(body.result)) throw new Error(`cloudflare GET ${path}: page ${page} has no result list; refusing a partial read`);
      const result: T[] = Array.isArray(body.result) ? body.result : [];
      total = Math.max(total, body.result_info?.total_count ?? 0);
      out.push(...result);
      const totalPages = body.result_info?.total_pages;
      if (result.length === 0) break;
      if (typeof totalPages === "number") {
        if (page >= totalPages) break;
      } else if (result.length < perPage) {
        break; // no result_info: keep paging while pages come back full, never truncate silently
      }
      if (page === MAX_PAGES) throw new Error(`cloudflare GET ${path}: more than ${MAX_PAGES} pages; refusing a partial read`);
    }
    if (strict && out.length < total) throw new Error(`cloudflare GET ${path}: ${out.length} of ${total} read; refusing a partial read`);
    return out;
  }

  /** A list that comes in one response. Strict: an answer with no list in it, or with fewer items than its total, throws. */
  async getAll<T>(path: string, query?: Record<string, string>): Promise<T[]> {
    const body = await this.api.get<{ result?: T[] | null; result_info?: { total_count?: number } }>(path, query);
    const { result, result_info } = body;
    if (!Array.isArray(result)) throw new Error(`cloudflare GET ${path}: no result list; refusing a partial read`);
    const total = result_info?.total_count ?? 0;
    if (result.length < total) throw new Error(`cloudflare GET ${path}: ${result.length} of ${total} read; refusing a partial read`);
    return result;
  }

  private async result<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.api.request<Envelope<T>>(method, path, body === undefined ? {} : { body });
    return res.result as T;
  }

  // ---------- reads ----------

  /** GET /zones?account.id= (per_page max 50). */
  listZones(strict?: boolean): Promise<Zone[]> {
    return this.listAll<Zone>("/zones", { "account.id": this.accountId }, 50, strict);
  }
  listTargets(): Promise<InfraTarget[]> {
    return this.listAll<InfraTarget>(`${this.acct}/infrastructure/targets`, {}, 1000);
  }
  listAccessApps(strict?: boolean): Promise<AccessApp[]> {
    return this.listAll<AccessApp>(`${this.acct}/access/apps`, {}, 1000, strict);
  }
  /** The account's reusable Access policies (the installer grant's policy is one), all pages or an error. */
  listAccessPolicies(): Promise<AccessPolicy[]> {
    return this.listAll<AccessPolicy>(`${this.acct}/access/policies`, {}, 50);
  }
  getTunnelConfig(tunnelId: string): Promise<TunnelConfiguration> {
    return this.result<TunnelConfiguration>("GET", `${this.acct}/cfd_tunnel/${tunnelId}/configurations`);
  }
  /** Every record of the zone (all types): ssh-, vpc-, site names and their dependents. */
  listDnsRecords(zoneId: string): Promise<DnsRecord[]> {
    return this.listAll<DnsRecord>(`/zones/${zoneId}/dns_records`, {}, 5000);
  }

  /**
   * The zone's WAF custom rules entry point ruleset, or null when the zone has none (404).
   * Token permission: Zone WAF Read or Zone WAF Write ("Zone WAF: Edit" in the dashboard).
   */
  async getWafEntrypoint(zoneId: string): Promise<WafRuleset | null> {
    try {
      return await this.result<WafRuleset>("GET", `/zones/${zoneId}/rulesets/phases/${WAF_PHASE}/entrypoint`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * Every Gateway rule of the account. The docs show result_info with page, per_page and
   * total_count (no total_pages) and name no page parameters, so pages are followed until
   * total_count rules are read; a response without result_info is the whole list. A page that adds
   * no new rule while some are missing throws: never a partial read (a missed rule of the tool's
   * would be created twice, a missed default deny would block every apply).
   * Token permission: Zero Trust Read or Zero Trust Write ("Zero Trust: Edit" in the dashboard).
   */
  async listGatewayRules(): Promise<GatewayRule[]> {
    const path = `${this.acct}/gateway/rules`;
    const perPage = 100;
    const byId = new Map<string, GatewayRule>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await this.api.get<{ result?: GatewayRule[] | null; result_info?: { per_page?: number; total_count?: number } }>(path, { page, per_page: perPage });
      const result = Array.isArray(body.result) ? body.result : [];
      const before = byId.size;
      for (const r of result) byId.set(r.id, r);
      const info = body.result_info;
      if (!result.length || !info) break;
      if (typeof info.total_count === "number") {
        if (byId.size >= info.total_count) break;
        if (byId.size === before) throw new Error(`cloudflare GET ${path}: page ${page} added no rule (${byId.size} of ${info.total_count}); refusing a partial read`);
      } else if (result.length < (info.per_page ?? perPage)) break;
      if (page === MAX_PAGES) throw new Error(`cloudflare GET ${path}: more than ${MAX_PAGES} pages; refusing a partial read`);
    }
    return [...byId.values()];
  }

  // ---------- writes ----------

  createTarget(b: unknown): Promise<InfraTarget> {
    return this.result("POST", `${this.acct}/infrastructure/targets`, b);
  }
  updateTarget(id: string, b: unknown): Promise<InfraTarget> {
    return this.result("PUT", `${this.acct}/infrastructure/targets/${id}`, b);
  }
  async deleteTarget(id: string): Promise<void> {
    await this.api.request("DELETE", `${this.acct}/infrastructure/targets/${id}`);
  }
  createApp(b: unknown): Promise<AccessApp> {
    return this.result("POST", `${this.acct}/access/apps`, b);
  }
  updateApp(id: string, b: unknown): Promise<AccessApp> {
    return this.result("PUT", `${this.acct}/access/apps/${id}`, b);
  }
  async deleteApp(id: string): Promise<void> {
    await this.api.request("DELETE", `${this.acct}/access/apps/${id}`);
  }
  /** PUT replaces the whole document: callers send back every key they read. */
  async putTunnelConfig(tunnelId: string, config: TunnelConfigDoc): Promise<void> {
    await this.api.request("PUT", `${this.acct}/cfd_tunnel/${tunnelId}/configurations`, { body: { config } });
  }
  createDns(zoneId: string, b: unknown): Promise<DnsRecord> {
    return this.result("POST", `/zones/${zoneId}/dns_records`, b);
  }
  patchDns(zoneId: string, id: string, b: unknown): Promise<DnsRecord> {
    return this.result("PATCH", `/zones/${zoneId}/dns_records/${id}`, b);
  }
  async deleteDns(zoneId: string, id: string): Promise<void> {
    await this.api.request("DELETE", `/zones/${zoneId}/dns_records/${id}`);
  }
  /**
   * WAF custom rules (decision 21), one rule at a time so the zone's other rules are never sent:
   * the entry point ruleset is created (POST /rulesets, kind zone) only when the zone has none;
   * otherwise a rule is added, updated or deleted through the per-rule endpoints. Never PUT.
   */
  createWafEntrypoint(zoneId: string, rule: Omit<WafRule, "id">): Promise<WafRuleset> {
    return this.result("POST", `/zones/${zoneId}/rulesets`, { name: "default", kind: "zone", phase: WAF_PHASE, rules: [rule] });
  }
  addWafRule(zoneId: string, rulesetId: string, rule: Omit<WafRule, "id"> & { position?: { before: string } | { after: string } | { index: number } }): Promise<WafRuleset> {
    return this.result("POST", `/zones/${zoneId}/rulesets/${rulesetId}/rules`, rule);
  }
  updateWafRule(zoneId: string, rulesetId: string, ruleId: string, rule: Omit<WafRule, "id">): Promise<WafRuleset> {
    return this.result("PATCH", `/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`, rule);
  }
  async deleteWafRule(zoneId: string, rulesetId: string, ruleId: string): Promise<void> {
    await this.api.request("DELETE", `/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`);
  }
  /** Gateway rules (decision 38; token permission Zero Trust Write). PUT replaces the rule: send every field. */
  createGatewayRule(b: unknown): Promise<GatewayRule> {
    return this.result("POST", `${this.acct}/gateway/rules`, b);
  }
  updateGatewayRule(id: string, b: unknown): Promise<GatewayRule> {
    return this.result("PUT", `${this.acct}/gateway/rules/${id}`, b);
  }
  async deleteGatewayRule(id: string): Promise<void> {
    await this.api.request("DELETE", `${this.acct}/gateway/rules/${id}`);
  }
}
