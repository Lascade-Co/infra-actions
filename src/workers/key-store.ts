// Reads and writes the keys of staging Workers (keys.ts). The secret of a new token is in the answer
// that makes it and nowhere else: it goes straight into the two places, and is masked in every output
// of the run before its first use. An error here names the step, the status and the API's codes, never
// the API's text, which may repeat the request.
//
// Nothing is tried again: after an unclear answer the token is deleted by its name, and the next run
// starts over.

import type { CfClient } from "../cloudflare/client.js";
import { lc } from "../cloudflare/bodies.js";
import type { AccessApp } from "../cloudflare/types.js";
import { ApiError } from "../core/http.js";
import type { PlanOp } from "../core/plan.js";
import type { Secrets } from "../core/secrets.js";
import { KEY_SECRETS, type KeySecret, parseTokenName, type ServiceToken, type StoredNames, tokenName } from "./keys.js";

/** Cloudflare's own default for a new token, written out: one year. */
const DURATION = "8760h";

const tokensPath = (cf: CfClient) => `/accounts/${cf.accountId}/access/service_tokens`;
const secretsPath = (cf: CfClient, worker: string) => `/accounts/${cf.accountId}/workers/scripts/${worker}/secrets`;
const workerPath = (cf: CfClient, worker: string) => `/accounts/${cf.accountId}/workers/workers/${worker}`;

const isGone = (e: unknown): boolean => e instanceof ApiError && e.status === 404;

/** The tool's own service tokens for Workers; of anyone else's nothing is kept. */
export async function listKeyTokens(cf: CfClient): Promise<ServiceToken[]> {
  const all = await cf.listAll<ServiceToken>(tokensPath(cf), {}, 50, true);
  return all.filter((t) => parseTokenName(t.name ?? "")).map(({ id, name, client_id, expires_at, enabled }) => ({ id, name, client_id, ...(expires_at ? { expires_at } : {}), ...(enabled !== undefined ? { enabled } : {}) }));
}

/** Names only: Cloudflare never gives a value back. A Worker that is gone has none. */
export async function storedNames(cf: CfClient, worker: string): Promise<StoredNames> {
  type Settings = { result?: { previews_base_config?: { env?: Record<string, unknown> | null } | null } };
  const none = <T>(value: T) => (e: unknown): T => {
    if (isGone(e)) return value;
    throw e;
  };
  const [secrets, settings] = await Promise.all([
    cf.getAll<{ name: string }>(secretsPath(cf, worker)).catch(none([])),
    cf.api.get<Settings>(workerPath(cf, worker)).catch(none<Settings>({ result: {} })),
  ]);
  if (!settings.result) throw new Error(`cloudflare GET ${workerPath(cf, worker)}: no result`);
  return { worker: secrets.map((s) => s.name), previews: Object.keys(settings.result.previews_base_config?.env ?? {}) };
}

/** The op is not done now, and nothing is wrong: a later run does it. */
export class KeptError extends Error {}

const briefly = (e: unknown): string => (e instanceof ApiError ? `HTTP ${e.status}${e.codes.length ? `, codes ${e.codes.join(", ")}` : ""}` : "no clear answer");

async function step<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw new Error(`${what} failed (${briefly(e)})`);
  }
}

const holdsToken = (a: AccessApp, ids: ReadonlySet<string>): boolean =>
  !!a.policies?.some((p) => [...(p.include ?? []), ...(p.require ?? []), ...(p.exclude ?? [])].some((r) => ids.has(lc((r as { service_token?: { token_id?: string } }).service_token?.token_id))));

/** `access` reads everything and writes the service tokens; `workers` writes the Worker's secrets and settings. */
export class KeyStore {
  constructor(
    private readonly access: CfClient,
    private readonly workers: CfClient,
    private readonly secrets: Pick<Secrets, "mask">,
  ) {}

  async perform(op: PlanOp): Promise<void> {
    if (op.action === "delete") return this.remove(op.key);
    const { hosts, does } = op.after as { hosts: string[]; does?: string[] };
    if (op.action === "create") return this.create(op.key, hosts);
    return this.update(op.key, op.ids!.id!, hosts, does ?? []);
  }

  private tokensOf = async (worker: string): Promise<ServiceToken[]> => (await listKeyTokens(this.access)).filter((t) => parseTokenName(t.name)!.worker === worker);

  private deleteToken = async (id: string): Promise<void> => {
    await this.access.api.request("DELETE", `${tokensPath(this.access)}/${id}`).catch((e: unknown) => {
      if (!isGone(e)) throw e;
    });
  };

  /** Into the Worker, then into the settings of its Previews. Every other setting there stays. */
  private async put(worker: string, name: KeySecret, text: string): Promise<void> {
    const secret = { type: "secret_text", text };
    await step(`writing ${name} into the Worker`, () => this.workers.api.request("PUT", secretsPath(this.workers, worker), { body: { name, ...secret } }));
    await step(`writing ${name} for its Previews`, () => this.patchPreviews(worker, { [name]: secret }));
  }

  private patchPreviews(worker: string, env: Record<string, unknown>): Promise<unknown> {
    return this.workers.api.request("PATCH", workerPath(this.workers, worker), { body: { previews_base_config: { env } }, contentType: "application/merge-patch+json" });
  }

  /** The hosts first, so that nothing takes the rest for a key. */
  private async clear(worker: string): Promise<void> {
    const stored = await step("reading the names of the Worker's secrets", () => storedNames(this.access, worker));
    for (const name of [...KEY_SECRETS].reverse()) {
      if (stored.worker.includes(name)) await step(`taking ${name} out of the Worker`, () => this.workers.api.request("DELETE", `${secretsPath(this.workers, worker)}/${name}`));
      if (stored.previews.includes(name)) await step(`taking ${name} from its Previews`, () => this.patchPreviews(worker, { [name]: null }));
    }
  }

  private async create(worker: string, hosts: readonly string[]): Promise<void> {
    // Whatever is there is of no use: a token nobody holds, or a key with a part missing. It goes first, so there are never two.
    await this.clear(worker);
    for (const t of await step("reading the service tokens", () => this.tokensOf(worker))) await step("deleting the old service token", () => this.deleteToken(t.id));

    try {
      const token = await step("making the service token", async () => {
        const { result } = await this.access.api.request<{ result?: { id?: string; client_id?: string; client_secret?: string } }>("POST", tokensPath(this.access), { body: { name: tokenName(worker), duration: DURATION } });
        if (result?.client_secret) this.secrets.mask(result.client_secret);
        if (!result?.id || !result.client_id || !result.client_secret) throw new Error("incomplete answer");
        return { id: result.id, client_id: result.client_id, client_secret: result.client_secret };
      });
      await this.put(worker, "STAGING_KEY_ID", token.client_id);
      await this.put(worker, "STAGING_KEY_SECRET", token.client_secret);
      await this.put(worker, "STAGING_KEY_HOSTS", JSON.stringify(hosts));
      await this.finish(worker, token.id, hosts);
    } catch (e) {
      throw new Error(`${(e as Error).message}; ${await this.undo(worker)}`);
    }
  }

  /** The name that says the key is complete, written last. */
  private async finish(worker: string, id: string, hosts: readonly string[]): Promise<void> {
    const stored = await step("reading the names of the Worker's secrets", () => storedNames(this.access, worker));
    const missing = KEY_SECRETS.filter((name) => !stored.worker.includes(name) || !stored.previews.includes(name));
    if (missing.length) throw new Error(`${missing.join(", ")} can't be found after writing`);
    await step("naming the service token as complete", () => this.access.api.request("PUT", `${tokensPath(this.access)}/${id}`, { body: { name: tokenName(worker, hosts) } }));
  }

  /** By name, so that it also finds a token whose answer never came. Says what became of it. */
  private async undo(worker: string): Promise<string> {
    let said = "the new token was deleted, and the next apply makes another";
    try {
      for (const t of await this.tokensOf(worker)) await this.deleteToken(t.id);
    } catch (e) {
      said = `the new token could not be deleted (${briefly(e)}): no login has it and nobody holds its secret; the next apply replaces it, or delete the service token "${tokenName(worker)}" in Cloudflare`;
    }
    // Its names in the Worker are of no use now, and would stop the Worker's deploys.
    await this.clear(worker).catch((e: Error) => {
      said += `; ${e.message}`;
    });
    return said;
  }

  /** Each part by itself: a key that works is never given up over one of them. */
  private async update(worker: string, id: string, hosts: readonly string[], does: readonly string[]): Promise<void> {
    if (does.includes("renew")) await step("renewing the service token", () => this.access.api.request("POST", `${tokensPath(this.access)}/${id}/refresh`));
    if (does.includes("id")) {
      const token = (await step("reading the service tokens", () => this.tokensOf(worker))).find((t) => t.id === id);
      if (!token) throw new Error("the service token is gone since the plan; the next apply makes a new key");
      await this.put(worker, "STAGING_KEY_ID", token.client_id);
    }
    if (does.includes("hosts")) {
      await this.put(worker, "STAGING_KEY_HOSTS", JSON.stringify(hosts));
      await this.finish(worker, id, hosts);
    }
  }

  private async remove(worker: string): Promise<void> {
    const tokens = await step("reading the service tokens", () => this.tokensOf(worker));
    const ids = new Set(tokens.map((t) => lc(t.id)));
    const login = (await step("reading the logins", () => this.access.listAccessApps(true))).find((a) => holdsToken(a, ids));
    if (login) throw new KeptError(`kept for now: Access app "${login.name ?? login.id}" still lets it in`);
    await this.clear(worker);
    for (const id of ids) await step("deleting the service token", () => this.deleteToken(id));
  }
}
