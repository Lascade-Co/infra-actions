// Pure: the keys of staging Workers. A who-list that names worker:<name> gives that staging Worker a
// service token of its own, "infra-sync: worker <name>", whose id and secret only the Worker holds,
// with the hosts it is for.
//
// Three secrets hold it, each in two places: on the Worker, and in the settings its Previews start
// from. The deploy runner reads the same names. Their values can't be read back, so the token's name
// says how far the tool got. Only names that end like this are the tool's; any other token is left alone:
//   (unfinished)    just made; nobody holds it unless the next form follows, so it is replaced
//   (hosts <hash>)  the key is complete, with the hash of the host list that was written
//   (replaced)      it gave way to a new key, and goes once no login names it
//
// The logins (cloudflare/plan.ts, logins.ts) take a token only from WorkerKey, so only once its key is
// complete; a key goes only when no login has its token any more (key-store.ts looks right before).

import { lc } from "../cloudflare/bodies.js";
import type { AccessApp, ReadError } from "../cloudflare/types.js";
import { NAME_PREFIX } from "../core/constants.js";
import type { DesiredAccess, DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { peopleSetId } from "../core/naming.js";
import type { PlanOp } from "../core/plan.js";
import type { WorkerKey } from "../core/who.js";
import { stagingWorkerName } from "./names.js";
import type { WorkersObserved } from "./observe.js";
import { PHASE } from "./phase.js";

/** Written in this order, and taken away in the opposite one: a Worker with hosts has the rest. */
export const KEY_SECRETS = ["STAGING_KEY_ID", "STAGING_KEY_SECRET", "STAGING_KEY_HOSTS"] as const;
export type KeySecret = (typeof KEY_SECRETS)[number];

const DAY = 24 * 60 * 60 * 1000;
/** A token this close to its end is renewed. Its secret stays. */
const RENEW_DAYS = 60;

export interface ServiceToken {
  id: string;
  name: string;
  client_id: string;
  expires_at?: string | null;
  enabled?: boolean;
}

/** The names of the secrets in each of the two places. */
export interface StoredNames {
  worker: string[];
  previews: string[];
}

export interface KeysObserved {
  /** The tool's own service tokens for Workers. */
  tokens: ServiceToken[] | ReadError;
  /** Names of tokens that look like the tool's but aren't. */
  others?: string[];
  /** By staging Worker, for those that exist and either are named by a list or have a token. */
  stored: Record<string, StoredNames | ReadError>;
  /** When it was read (ISO time). */
  at: string;
}

const PREFIX = `${NAME_PREFIX} worker `;
const hashOf = (hosts: readonly string[]): string => peopleSetId(hosts);
/** The three forms of a token's name, the last with the hosts of its key. */
export const tokenName = (worker: string, state: "unfinished" | "replaced" | readonly string[]): string =>
  `${PREFIX}${worker} (${typeof state === "string" ? state : `hosts ${hashOf(state)}`})`;

/** The staging Worker a token of the tool's is for; undefined for any other token, however alike its name is. */
export function parseTokenName(name: string): { worker: string; hosts?: string; replaced?: true } | undefined {
  if (!name.startsWith(PREFIX)) return undefined;
  const m = /^([a-z0-9][a-z0-9_-]*-staging) \((?:unfinished|(replaced)|hosts ([0-9a-f]{12}))\)$/.exec(name.slice(PREFIX.length));
  return m ? { worker: m[1]!, ...(m[2] ? { replaced: true as const } : {}), ...(m[3] ? { hosts: m[3] } : {}) } : undefined;
}

/** Someone else's token, with a name like the tool's. */
export const looksLikeKey = (name: string): boolean => name.startsWith(PREFIX) && !parseTokenName(name);

/** The staging Workers the lists name, each with every host whose lists do. A list for one path counts for its host. */
export function wantedKeys(desired: Pick<DesiredState, "droplets" | "workers">): Map<string, string[]> {
  const found = new Map<string, Set<string>>();
  const add = (hosts: readonly string[], access: readonly DesiredAccess[]) => {
    for (const w of access.flatMap((a) => a.who)) {
      if (w.kind === "worker") found.set(w.name, new Set([...(found.get(w.name) ?? []), ...hosts.map(lc)]));
    }
  };
  for (const d of desired.droplets) if (d.web) add(d.web.hostnames, d.web.access);
  for (const w of desired.workers) for (const h of w.hosts) add([h.hostname], h.access);
  return new Map([...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, hosts]) => [name, [...hosts].sort()]));
}

/** The app lets in one of these tokens, or names it at all. */
export const namesToken = (a: AccessApp, ids: ReadonlySet<string>): boolean =>
  !!a.policies?.some((p) => [...(p.include ?? []), ...(p.require ?? []), ...(p.exclude ?? [])].some((r) => ids.has(lc((r as { service_token?: { token_id?: string } }).service_token?.token_id))));

type Repair = "id" | "hosts" | "renew";
type State =
  | { is: "unread"; why: string }
  /** Someone switched the token off by hand. */
  | { is: "off" }
  | { is: "none"; why?: string }
  | { is: "complete"; token: ServiceToken; todo: Repair[] };

function stateOf(keys: KeysObserved | undefined, worker: string, hosts: readonly string[]): State {
  if (!keys) return { is: "unread", why: "not read" };
  if ("error" in keys.tokens) return { is: "unread", why: `the service tokens: ${keys.tokens.error}` };
  const stored = keys.stored[worker] ?? { worker: [], previews: [] };
  if ("error" in stored) return { is: "unread", why: `the secrets of Worker ${worker}: ${stored.error}` };
  const mine = keys.tokens.filter((t) => {
    const parsed = parseTokenName(t.name);
    return parsed?.worker === worker && !parsed.replaced;
  });
  if (!mine.length) return { is: "none" };
  if (mine.some((t) => t.enabled === false)) return { is: "off" };
  const token = mine[0]!, hash = parseTokenName(token.name)!.hosts;
  const has = (name: KeySecret) => stored.worker.includes(name) && stored.previews.includes(name);
  if (mine.length > 1) return { is: "none", why: "it has several tokens" };
  if (!hash) return { is: "none", why: "its key was never finished" };
  if (!has("STAGING_KEY_SECRET")) return { is: "none", why: "the secret of its key is gone, and can't be read back" };
  const todo: Repair[] = [];
  if (!has("STAGING_KEY_ID")) todo.push("id");
  if (!has("STAGING_KEY_HOSTS") || hash !== hashOf(hosts)) todo.push("hosts");
  if (token.expires_at && Date.parse(token.expires_at) - Date.parse(keys.at) < RENEW_DAYS * DAY) todo.push("renew");
  return { is: "complete", token, todo };
}

/** What the logins may use, for every staging Worker a list names. */
export function workerKeys(desired: DesiredState, observed: WorkersObserved): Map<string, WorkerKey> {
  return new Map([...wantedKeys(desired)].map(([worker, hosts]) => {
    const state = stateOf(observed.keys, worker, hosts);
    return [worker, { worker, hosts, ...(state.is === "complete" ? { tokenId: state.token.id } : state.is === "unread" ? { unread: state.why } : {}) }];
  }));
}

/** `made`: the op that makes a staging Worker in this plan, by its name. */
export function planKeys(desired: DesiredState, observed: WorkersObserved, made: ReadonlyMap<string, string>): { ops: PlanOp[]; unchanged: number; diagnostics: Diagnostic[] } {
  const ops: PlanOp[] = [];
  const diagnostics: Diagnostic[] = [];
  let unchanged = 0;
  const wanted = wantedKeys(desired);
  const op = (worker: string, site: string | undefined, phase: number, rest: Pick<PlanOp, "action" | "before" | "after" | "reason">, ids: Record<string, string> = {}) =>
    ops.push({ provider: "cloudflare", module: "workers", kind: "worker-key", key: worker, ...rest, ...(site ? { worker: site } : {}), ids: { phase: String(phase), ...ids } });

  for (const [worker, hosts] of wanted) {
    const site = desired.workers.find((w) => w.staging?.worker === worker);
    if (!site) continue; // The checks report it.
    const warn = (code: string, message: string) => diagnostics.push({ level: "warning", code, file: site.source, message });
    const state = stateOf(observed.keys, worker, hosts);
    if (state.is === "unread") {
      warn("worker-key-unread", `the key of ${worker} can't be read, so it stays as it is, and so do the logins that name the Worker (${hosts.join(", ")}): ${state.why}`);
      continue;
    }
    if (state.is === "off") {
      warn("worker-key-off", `the service token of ${worker} was switched off by hand, so it can't call ${hosts.join(", ")}. Switch it on again, or delete it to get a new key`);
      continue;
    }
    if (state.is === "complete") {
      const { token, todo } = state;
      if (!todo.length) {
        unchanged++;
        continue;
      }
      const why = [
        ...(todo.includes("hosts") ? [`the hosts it may call are now ${hosts.join(", ")}`] : []),
        ...(todo.includes("id") ? ["its id is missing in the Worker"] : []),
        ...(todo.includes("renew") ? [`its token ends on ${token.expires_at!.slice(0, 10)} and is renewed for a year`] : []),
      ];
      op(worker, site.name, PHASE.key, { action: "update", before: { expires: token.expires_at ?? null }, after: { hosts, does: todo }, reason: `the key of ${worker}: ${why.join("; ")}. The secret stays` }, { id: token.id });
      continue;
    }
    const live = observed.workers.find((w) => w.name === worker);
    const dep = made.get(worker);
    if ((!live || live.deployed === false) && !dep) {
      warn("worker-key-waits", `${worker} gets its key once the Worker is there. Until then the logins of ${hosts.join(", ")} are built without it`);
      continue;
    }
    op(worker, site.name, PHASE.key, { action: "create", before: null, after: { hosts }, reason: `${worker} gets a ${state.why ? `new key (${state.why})` : "key"} for ${hosts.join(", ")}. Their logins take it in the same apply, once the Worker has it (each is listed)` }, dep ? { deps: JSON.stringify([dep]) } : {});
  }

  // The old token of a key that was replaced while a login couldn't change: it goes once none names it.
  const all = observed.keys && !("error" in observed.keys.tokens) ? observed.keys.tokens : [];
  for (const t of all) {
    const { worker, replaced } = parseTokenName(t.name)!;
    if (!replaced || !wanted.has(worker)) continue;
    const site = desired.workers.find((w) => w.staging?.worker === worker)?.name;
    const login = observed.apps.find((a) => namesToken(a, new Set([lc(t.id)])));
    const rest = { before: { token: t.name }, after: null };
    if (login) op(`${worker} (old token ${t.id})`, site, PHASE.unkey, { ...rest, action: "report", reason: `the old token of ${worker} is of no use any more, but Access app "${login.name ?? login.id}" still names it: it goes once that login has changed` });
    else op(`${worker} (old token ${t.id})`, site, PHASE.unkey, { ...rest, action: "delete", reason: `the old token of ${worker}: its key was replaced, and no login names it any more` }, { id: t.id, replaced: worker });
  }

  // Only by the tool's own token name, so nothing is read or taken from a Worker that never had a key.
  const unused = new Map(all.flatMap((t) => {
    const worker = parseTokenName(t.name)?.worker;
    return worker && !wanted.has(worker) ? [[worker, t.id] as const] : [];
  }));
  for (const [worker, id] of unused) {
    const site = desired.workers.find((w) => w.staging?.worker === worker)?.name ?? desired.baseWorkers?.find((b) => stagingWorkerName(b.file.name) === worker)?.file.name;
    op(worker, site, PHASE.unkey, { action: "delete", before: { tokens: all.filter((t) => parseTokenName(t.name)!.worker === worker).map((t) => t.name) }, after: null, reason: `no list names ${worker} any more: once no login has its token, the key leaves the Worker and the token is deleted` }, { id });
  }
  return { ops, unchanged, diagnostics };
}
