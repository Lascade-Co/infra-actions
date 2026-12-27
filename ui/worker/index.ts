// The site's backend. Static files are served by Cloudflare without running this; /api/* comes here (wrangler.jsonc),
// is answered only to a signed-in person, and is read-only but for POST /api/pull-request.
import type { Part, PullRequestMade, Status } from "../src/live/types";
import { isRange, type Range } from "../src/live/types";
import baked from "../src/generated/data.json";
import { signedInEmail } from "./access";
import { Cloudflare } from "./cloudflare";
import { DigitalOcean } from "./digitalocean";
import type { Env, Outside } from "./env";
import { GitHub, readAsk, Refused } from "./github";
import { OneUptime } from "./oneuptime";
import { readSite, type BakedData, type Site } from "./site";
import { part, SourceError } from "./source";

const send = (text: string, status = 200): Response =>
  new Response(text, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
const json = (body: unknown, status = 200): Response => send(JSON.stringify(body), status);
const problem = (status: number, message: string): Response => json({ error: message }, status);

/** Answers kept between requests, shared by everyone signed in: the sources see one request, not one per open page. */
export interface Store {
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string, seconds: number): Promise<void>;
}
/** Cloudflare's cache, under addresses no request can reach: only this file reads them, after the sign-in check. */
const edgeStore: Store = {
  async get(key) {
    return (await (caches as unknown as { default: Cache }).default.match(`https://infra-ui.invalid/${key}`))?.text();
  },
  async put(key, value, seconds) {
    await (caches as unknown as { default: Cache }).default.put(`https://infra-ui.invalid/${key}`, new Response(value, { headers: { "cache-control": `max-age=${seconds}` } }));
  },
};

/** Requests for the same thing while it loads wait for the one that asked first. */
const loading = new Map<string, Promise<string>>();
async function kept<T>(store: Store, key: string, seconds: number, load: () => Promise<T>, whole: (v: T) => boolean): Promise<string> {
  const held = await store.get(key).catch(() => undefined);
  if (held !== undefined) return held;
  let run = loading.get(key);
  if (!run) {
    run = (async () => {
      const value = await load();
      const text = JSON.stringify(value);
      // A failure is kept briefly, so that a source in trouble is not asked by every open page.
      await store.put(key, text, whole(value) ? seconds : 15).catch(() => undefined);
      return text;
    })().finally(() => loading.delete(key));
    loading.set(key, run);
  }
  return run;
}

export async function handleApi(request: Request, env: Env, site: Site, out: Outside, store: Store): Promise<Response> {
  if (!env.ACCESS_AUD) return problem(503, "Live data is not set up yet: this site doesn't know its login's audience tag.");
  const email = await signedInEmail(request, { teamDomain: site.teamDomain, aud: env.ACCESS_AUD, emailDomain: site.emailDomain }, out);
  if (!email) return problem(401, "Your sign-in has expired. Reload the page.");

  const url = new URL(request.url);
  const one = new OneUptime(env, site, out), ocean = new DigitalOcean(env, out), cloud = new Cloudflare(env, site, out), github = new GitHub(env, site, out);

  if (url.pathname === "/api/pull-request") {
    if (request.method !== "POST") return problem(405, "Use POST.");
    // Only this page may send it: a form on another site can't set this type, and a script there has another origin.
    if (request.headers.get("origin") !== url.origin || !/^application\/json\b/.test(request.headers.get("content-type") ?? "")) return problem(403, "This request didn't come from this site.");
    try {
      const made: PullRequestMade = await github.open(readAsk(await request.json().catch(() => null)), email);
      return json(made, 201);
    } catch (e) {
      if (e instanceof Refused) return problem(e.status, e.message);
      return problem(502, e instanceof SourceError ? e.message : "The pull request could not be created.");
    }
  }
  if (request.method !== "GET") return problem(405, "Use GET.");

  const range = url.searchParams.get("range") ?? "1h";
  if (!isRange(range)) return problem(400, "Unknown time range.");
  const name = url.searchParams.get("name") ?? "";
  const droplet = site.droplets.get(name);
  const isDroplet = droplet !== undefined, isWorker = site.workers.has(name);

  const panel = async <T>(key: string, seconds: number, source: string, on: boolean, load: () => Promise<T>): Promise<Response> => {
    const text = await kept<Part<T>>(store, `${key}?${new URLSearchParams({ name, range })}`, seconds, () => part(source, on, load), (p) => p.ok);
    return send(text);
  };
  const longer = (r: Range) => (r === "1h" ? 60 : r === "7d" ? 600 : 180);

  if (url.pathname === "/api/plans") return send(await kept(store, "plans", 60, () => part("GitHub", github.on, () => github.pulls()), (p) => p.ok));
  if (url.pathname === "/api/plan") {
    const number = url.searchParams.get("number") ?? "";
    if (!/^[1-9][0-9]{0,8}$/.test(number)) return problem(400, "This is not a pull request number.");
    return send(await kept(store, `plan?number=${number}`, 30, () => part("GitHub", github.on, () => github.plan(Number(number))), (p) => p.ok));
  }

  // Cloudflare knows more about a Worker, but only with a token of its own. The monitoring Worker's numbers need nothing.
  const workers = cloud.on ? { name: "Cloudflare", from: cloud } : { name: "OneUptime", from: one };

  switch (url.pathname) {
    case "/api/status":
      return json({ email, oneuptime: one.on, digitalocean: ocean.on, cloudflare: cloud.on, github: github.on } satisfies Status);
    case "/api/overview": {
      const text = await kept(store, `overview?range=${range}`, 60, () => one.overview(range), (o) => o.traffic.ok && o.incidents.ok && o.logs.ok);
      return send(text);
    }
    case "/api/workers":
      return panel("workers", 180, workers.name, workers.from.on, () => workers.from.workers());
    case "/api/traffic":
      if (!isDroplet && !isWorker) break;
      return panel("traffic", longer(range), "OneUptime", one.on, () => one.traffic(name, range));
    case "/api/worker":
      if (!isWorker) break;
      return panel("worker", longer(range), workers.name, workers.from.on, () => workers.from.worker(name, range));
  }
  if (isDroplet) {
    const id = droplet;
    const measured = <T>(load: (id: number) => Promise<T>) => async () => {
      if (id === null) throw new SourceError("This droplet is not in the last droplet list from DigitalOcean.");
      return load(id);
    };
    switch (url.pathname) {
      case "/api/app":
        return panel("app", longer(range), "OneUptime", one.on, () => one.app(name, range));
      case "/api/logs":
        return panel("logs", 60, "OneUptime", one.on, () => one.logs(name));
      case "/api/traces":
        return panel("traces", longer(range), "OneUptime", one.on, () => one.traces(name, range));
      case "/api/host":
        return panel("host", 300, "DigitalOcean", ocean.on, measured((d) => ocean.host(d, range)));
      case "/api/host/now":
        return panel("host-now", 900, "DigitalOcean", ocean.on, measured((d) => ocean.now(d)));
    }
  }
  return problem(404, "There is nothing here.");
}

let site: Site | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!new URL(request.url).pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      site ??= readSite(baked as unknown as BakedData);
      return await handleApi(request, env, site, { fetch: (...a) => fetch(...a), now: () => Date.now() }, edgeStore);
    } catch {
      return problem(500, "Something went wrong on this site.");
    }
  },
};
