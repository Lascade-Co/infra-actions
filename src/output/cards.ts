// The plan as outcomes: the operations of a run, grouped into what a reviewer decides on ("Ben loses SSH to db"), each
// with one drawing. Pure. Every change operation is on exactly one card; what no rule below knows goes on a plain one,
// so a new kind of operation can look dull here but can't go missing.

import type { Json, PlanOp } from "../core/plan.js";
import type { TakeOver } from "../workers/take-over.js";
import type { ReportNames } from "../core/report.js";
import type { MonitoringDelta } from "../monitoring/preview.js";
import { INSTALLER_TOKEN } from "../monitoring/resolve.js";
import { changeText, groupBy, opLabel, opName, PROVIDER_LABEL } from "./common.js";
import { and, cap, EVERYONE, few, fewServers, imageText, Names, regionText, sizeText } from "./names.js";
import { count, type OpView, type Picture, type PictureNode, type PictureRow, type PlanCard } from "./plan-view.js";

/** What a card is about, to find the warnings that belong to it. */
export interface Subject {
  /** Droplets and hostnames. */
  names: ReadonlySet<string>;
  /** Diagnostic code prefixes. */
  topics: readonly string[];
}
export interface Built {
  card: PlanCard;
  about: Subject;
}

/** One of a kind, in words a reviewer uses. */
const KIND: Record<PlanOp["kind"], [string, string?]> = {
  droplet: ["server"], "droplet-tags": ["server's tags", "servers' tags"], firewall: ["firewall"], "firewall-rule": ["firewall rule"],
  "infra-target": ["SSH target"], "infra-app": ["SSH access group"], "access-app": ["access rule"], "tunnel-ingress": ["tunnel route"], "dns-record": ["DNS record"],
  "waf-rule": ["WAF rule"], "gateway-rule": ["WARP rule"], worker: ["staging Worker"], "worker-key": ["staging Worker's key", "staging Workers' keys"], "worker-domain": ["Worker hostname"], "warp-include": ["WARP address"], "team-member": ["OneUptime invite"], "on-call-policy": ["on-call policy", "on-call policies"],
  "ssh-config": ["shared SSH config"], "agent-installation": ["monitoring agent"], "monitoring-worker": ["settings", "settings"], "monitoring-worker-code": ["monitoring service"], "agent-record": ["monitoring record"],
};
/** Who a device posture rule lets in. */
const OUR_DEVICES = "Our own devices (WARP)";
const DONE = { create: "created", update: "changed", delete: "removed" } as const;
type Change = keyof typeof DONE;
/** Longest raw value kept per operation; the comment and the page show the same text. */
const CHANGE_MAX = 4_000;
const LEFT_MAX = 7, ROWS_MAX = 12;

export function opView(op: PlanOp): OpView {
  const change = changeText(op);
  return {
    action: op.action, provider: PROVIDER_LABEL[op.provider], kind: KIND[op.kind][0], name: opLabel(op), reason: op.reason,
    ...(change ? { change: change.length > CHANGE_MAX ? `${change.slice(0, CHANGE_MAX)}…` : change } : {}),
  };
}

type Obj = Record<string, Json>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const minus = (a: readonly string[], b: readonly string[]): string[] => a.filter((x) => !b.includes(x));
const uniq = (xs: readonly string[]): string[] => [...new Set(xs)];
const changesOf = (ops: readonly PlanOp[]) => uniq(ops.map((op) => op.action)) as Change[];

/** Left of a fan: who stays, who goes, who comes. The ones who stay fold into one when there are many. */
function fanLeft(kept: string[], gone: string[], added: string[], icon: (name: string) => PictureNode["icon"], fresh: "new" | "risk" = "new"): PictureNode[] {
  const node = (name: string, state?: PictureNode["state"]): PictureNode => ({ name, icon: icon(name), ...(state ? { state } : {}) });
  const some = (names: string[], room: number, state?: PictureNode["state"]) =>
    names.length <= room ? names.map((n) => node(n, state)) : [...names.slice(0, room - 1).map((n) => node(n, state)), { ...node(names[0]!, state), name: `${names.length - room + 1} more` }];
  const changed = [...some(gone, 4, "gone"), ...some(added, 4, fresh)];
  return [...some(kept, Math.max(1, LEFT_MAX - changed.length)), ...changed];
}
const rowsOf = (rows: PictureRow[]): Picture => ({ type: "rows", rows: rows.length <= ROWS_MAX ? rows : [...rows.slice(0, ROWS_MAX - 1), { name: `and ${rows.length - ROWS_MAX + 1} more` }] });

/** The top fields that differ and are short enough to read. */
function fieldRows(op: PlanOp): PictureRow[] {
  const b = obj(op.before), a = obj(op.after);
  const say = (v: Json | undefined): string | undefined => {
    if (v === undefined || v === null) return undefined;
    const text = typeof v === "string" ? v : Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number") ? v.join(", ") : typeof v === "object" ? undefined : String(v);
    return text !== undefined && text.length <= 48 ? text : undefined;
  };
  return uniq([...Object.keys(b), ...Object.keys(a)]).filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k])).flatMap((k): PictureRow[] => {
    const old = say(b[k]), now = say(a[k]);
    if (old === undefined && now === undefined) return [];
    return [{ name: cap(k.replace(/_/g, " ")), ...(old !== undefined ? { old } : {}), now: now ?? "none", state: "new" }];
  });
}

/** The drawing has room for about 14 letters, and the end of a path says the most. */
const lastPart = (path: string) => (path.length <= 14 ? path : `…/${path.split("/").filter(Boolean).at(-1) ?? ""}`);

// ---------- who gets through an Access app ----------

interface Audience {
  who: string[];
  /** Anyone at all, with no login. */
  open: boolean;
  /** Somebody gets in with no login: everyone, or some addresses. */
  noLogin: boolean;
}
function audience(app: Json | null, n: Names, reason = ""): Audience {
  const who: string[] = [];
  let open = false, noLogin = false;
  for (const p of list(obj(app).policies).map(obj)) {
    const decision = str(p.decision);
    if (!decision) {
      const link = n.policy(p.id ?? p.reusable_policy);
      // The installer's own policy is known only by why it is attached.
      who.push(link !== "Staff" && reason.includes(INSTALLER_TOKEN) ? `${INSTALLER_TOKEN} token` : link);
      continue;
    }
    if (decision === "deny") continue;
    const bypass = decision === "bypass";
    for (const r of list(p.include).map(obj)) {
      if (r.everyone) {
        who.push(bypass ? EVERYONE : "Anyone who logs in");
        open ||= bypass;
      } else if (r.email) who.push(n.person(str(obj(r.email).email)));
      else if (r.email_domain) who.push(`Everyone at ${str(obj(r.email_domain).domain)}`);
      else if (r.ip) who.push(n.address(str(obj(r.ip).ip)));
      else if (r.device_posture) who.push(OUR_DEVICES);
      else if (r.service_token) who.push(n.token(obj(r.service_token).token_id));
      else who.push(Object.keys(r).join(", ").replace(/_/g, " "));
    }
    noLogin ||= bypass;
  }
  return { who: uniq(who), open, noLogin };
}
const iconOf = (n: Names) => (name: string): PictureNode["icon"] =>
  name === EVERYONE ? "globe" : name.endsWith("token") || name.startsWith("Worker ") ? "key" : n.isServer(name) || /^[\d.:a-f/]+$/i.test(name) ? "server" : "person";

/** "Ben can't, and Dana can now." */
const cutAndLet = (gone: string[], added: string[], cut: string, let_: string) => [gone.length ? `${few(gone, 8)} ${cut}.` : "", added.length ? `${few(added, 8)} ${let_}.` : ""].filter(Boolean).join(" ");
/** Servers in a drawing, where a list has no room. */
const boxed = (xs: string[]) => (xs.length === 1 ? xs[0]! : `${xs.length} servers`);
/** All of them by name, when the title has room for only some. */
const rest = (xs: string[]): { facts?: [string, string][] } => (xs.length > 5 ? { facts: [["Servers", and(xs)]] } : {});
/** Two or fewer by name in a title, more as a number. Addresses and tokens are no people. */
const people = (xs: string[]) => (xs.length <= 2 ? and(xs) : `${xs.length} ${xs.some((x) => / (token|rule)$|^[\d.:a-f/]+$|^(Everyone|Staff|Worker )/i.test(x)) ? "callers" : "people"}`);
/** "a service token can ..." at the start of a sentence. Names of servers keep their own letters. */
const start = (text: string) => text.replace(/(^|\. )a (?=service|shared|load|Kubernetes|fixed)/g, "$1A ");
const s = (xs: readonly string[]) => (xs.length === 1 ? "s" : "");

// ---------- the builder ----------

export function buildCards(ops: readonly PlanOp[], deltas: readonly MonitoringDelta[], known?: ReportNames): Built[] {
  const n = new Names(ops, known);
  const left = new Set(ops);
  const take = (pick: (op: PlanOp) => boolean): PlanOp[] => {
    const xs = [...left].filter(pick);
    for (const x of xs) left.delete(x);
    return xs;
  };
  const out: Array<{ rank: number; built: Built; ops: PlanOp[] }> = [];
  const add = (rank: number, card: Omit<PlanCard, "ops">, its: PlanOp[], topics: string[], names: string[] = []) => {
    const p = card.picture;
    // Nobody is worth drawing too.
    if (p.type === "fan" && !p.left.length) p.left.push({ name: "Nobody", icon: "person" });
    if (p.type === "rows" && !p.rows.length) p.rows.push({ name: card.tag, now: card.after });
    const made = { rank, ops: its, built: { card: { ...card, title: start(card.title), say: start(card.say || sentence(its[0]!.reason)) } as PlanCard, about: { names: new Set([...names, ...its.flatMap((op) => op.droplet ?? [])]), topics } } };
    out.push(made);
    return made;
  };
  type Card = ReturnType<typeof add>;
  const server = (d: string) => n.server(d);
  const servers = (ds: string[]) => fewServers(uniq(ds.map(server)));

  // ---------- new servers, each with the names, SSH and firewall it comes with ----------
  const isSshHost = (op: PlanOp): boolean => /(^|\s)ssh-/.test(op.key) && ["access-app", "tunnel-ingress", "dns-record"].includes(op.kind);
  const isPrivateName = (op: PlanOp): boolean => op.kind === "dns-record" && /^A vpc-/.test(op.key);
  const home = new Map<string, Card>();
  // ssh- and vpc- names hold the server's name with its dots as dashes: "ssh-celery-mail.example.com".
  const flat = (name: string) => name.split(".").slice(0, -2).join("-") + "." + name.split(".").slice(-2).join(".");
  const carries = (op: PlanOp) => flat(op.droplet ?? (op.kind === "infra-target" ? op.key : (/(?:^|\s)(?:ssh|vpc)-([^\s/]+)/.exec(op.key)?.[1] ?? op.key)));
  for (const op of take((x) => x.kind === "droplet" && x.action === "create")) {
    const name = op.key, a = obj(op.after);
    const its = [op, ...take((x) => x.droplet === name && (x.kind === "infra-target" || x.kind === "droplet-tags" || x.kind === "firewall" || x.kind === "agent-installation" || isSshHost(x) || isPrivateName(x)))];
    const ssh = its.find((x) => x.sshAccess)?.sshAccess?.after;
    const who = (ssh?.emails ?? []).map((e) => n.person(e));
    const size = str(a.size) && sizeText(str(a.size)), region = str(a.region) && regionText(str(a.region));
    home.set(flat(name), add(4, {
      tone: "new", tag: "New", title: `A new server, ${server(name)}, is created`,
      before: "No server", after: ["New server", size, region].filter(Boolean).join(", "),
      picture: { type: "fan", left: who.length ? fanLeft([], [], who, iconOf(n)) : [{ name: "Nobody yet", icon: "person" }], right: { name: server(name), sub: "new server", icon: "server", state: "new" } },
      say: who.length ? `${few(who, 8)} can log in over SSH as ${and(ssh!.usernames)}.` : "Nobody can log in over SSH yet.",
      facts: [["Size", size], ["Region", region], ["System", str(a.image) && imageText(str(a.image))], ["IP address", "Known once it exists"]].filter((f): f is [string, string] => !!f[1]),
    }, its, ["droplet-", "firewall-", "cloudflare-"], [name]));
  }

  // ---------- who may SSH ----------
  const access = take((op) => op.kind === "infra-target" && !!op.sshAccess);
  for (const group of groupBy(access, (op) => JSON.stringify(op.sshAccess)).values()) {
    const { before, after } = group[0]!.sshAccess!;
    const ds = uniq(group.map((op) => op.droplet ?? op.key)).sort();
    const was = before.emails.map((e) => n.person(e)), now = after.emails.map((e) => n.person(e));
    const gone = minus(was, now), added = minus(now, was), kept = minus(now, added);
    const to = servers(ds), root = before.usernames.includes("root") && !after.usernames.includes("root");
    const title = !now.length ? (was.length ? `Nobody can SSH to ${to} any more` : `SSH to ${to} is set up, for nobody yet`)
      : gone.length && added.length ? `${people(gone)} lose${s(gone)} SSH to ${to}, and ${people(added)} get${s(added)} it`
      : added.length ? `${people(added)} get${s(added)} SSH to ${to}`
      : gone.length ? `${people(gone)} lose${s(gone)} SSH to ${to}`
      : root ? `SSH to ${to} as root goes away` : `SSH to ${to} is set up again for the same people`;
    const as = now.length ? ` as ${and(after.usernames)}` : "";
    const card = add(2, {
      tone: "access", tag: "Access", title,
      before: few(was) || "Nobody", after: (few(now) || "Nobody") + (root ? `${as} only` : ""),
      picture: { type: "fan", left: fanLeft(kept, gone, added, iconOf(n)), right: { name: boxed(ds.map(server)), sub: now.length ? `SSH${as}` : "no SSH", icon: "server" } },
      say: [kept.length ? `${few(kept, 8)} keep${s(kept)} their access.` : "", cutAndLet(gone, added, "can't log in any more", "can log in after this")].filter(Boolean).join(" "),
      ...rest(ds.map(server)),
      ...(root ? { note: "Root login goes away. From then on it works only through the DigitalOcean web console." } : {}),
    }, group, ["cloudflare-"], ds);
    for (const d of ds) if (!home.has(flat(d))) home.set(flat(d), card);
  }

  // The parts that carry SSH go with the people they serve.
  for (const op of take((x) => (x.kind === "infra-target" || isSshHost(x)) && home.has(carries(x)))) home.get(carries(op))!.ops.push(op);
  const setOf = (op: PlanOp) => [op.before, op.after].map((v) => str(obj(obj(v).tags)["ssh-access"])).filter(Boolean);
  for (const op of take((x) => x.kind === "infra-app")) {
    const owner = out.find((c) => c.ops.some((x) => x.kind === "infra-target" && setOf(x).some((id) => op.key.includes(id)))) ?? out.find((c) => c.rank === 2);
    if (owner) owner.ops.push(op);
    else {
      const does = op.action as Change;
      add(2, {
        tone: does === "delete" ? "gone" : "access", tag: "Access", title: does === "create" ? "A new SSH access group is created" : does === "delete" ? "An SSH access group nobody uses any more is removed" : "An SSH access group is put back as the files say",
        before: does === "create" ? "None" : "Differs from the files", after: does === "delete" ? "Removed" : "As the files say",
        picture: rowsOf([{ name: op.key, now: DONE[does], state: does === "delete" ? "gone" : "new" }]), say: sentence(op.reason),
      }, [op], ["cloudflare-"]);
    }
  }
  // A server that leaves: the ways to it go together, and several that leave are one card.
  const parts = groupBy(take((x) => x.kind === "infra-target" || isSshHost(x) || (isPrivateName(x) && x.action === "delete")), carries);
  const leaving = [...parts].filter(([, its]) => its.every((op) => op.action === "delete") && !its.every(isPrivateName));
  const nameOf = (its: PlanOp[], key: string) => server(its.find((op) => op.droplet)?.droplet ?? its.find((op) => op.kind === "infra-target")?.key ?? key);
  for (const some of leaving.length > 2 ? [leaving] : leaving.map((x) => [x])) {
    const names = some.map(([key, its]) => nameOf(its, key)), its = some.flatMap((x) => x[1]), who = fewServers(names);
    const card = add(0, {
      tone: "gone", tag: "Goes away", title: `The SSH route to ${who} is removed`, before: "SSH works through Cloudflare", after: "No SSH through Cloudflare",
      picture: names.length === 1 ? { type: "fan", left: [{ name: "Anyone on SSH", icon: "person", state: "gone" }], right: { name: who, sub: "no SSH route", icon: "server", state: "gone" } } : rowsOf(names.map((name) => ({ name, now: "no SSH route", state: "gone" }))),
      say: `The names that lead to ${names.length === 1 ? "it" : "them"} go too. The server${names.length === 1 ? " itself is" : "s themselves are"} not touched.`,
    }, its, ["cloudflare-"], names);
    for (const [key] of some) {
      parts.delete(key);
      home.set(key, card);
    }
  }
  const routes = [...parts].flatMap(([key, its]) => {
    if (its.every(isPrivateName)) {
      for (const op of its) left.add(op);
      return [];
    }
    const app = its.find((op) => op.kind === "access-app" && op.action !== "delete");
    const was = app ? audience(app.before, n).who : [], now = app ? audience(app.after, n, app.reason).who : [];
    const gone = minus(was, now), added = minus(now, was), create = changesOf(its).every((x) => x === "create");
    // Who gets in changed, or only the way there. A new route's people are on its server's own card.
    const moves = !!app && app.before !== null && gone.length + added.length > 0;
    return [{ me: nameOf(its, key), its, was, now, gone, added, create, moves }];
  });
  for (const group of groupBy(routes, (x) => JSON.stringify(x.moves ? [x.gone, x.added] : [x.create, x.its[0]!.reason])).values()) {
    for (const some of group.length > 2 ? [group] : group.map((x) => [x])) {
      const { its: first, was, now, gone, added, create, moves } = some[0]!, many = some.length > 1, names = some.map((x) => x.me), who = fewServers(names), its = some.flatMap((x) => x.its);
      add(2, {
        tone: "access", tag: "Access",
        title: !moves ? (create ? `${who} get${many ? "" : "s"} an SSH route` : `The SSH route to ${who} is updated`) : gone.length && added.length ? `${people(gone)} can't SSH to ${who} any more, and ${people(added)} can` : added.length ? `${people(added)} can SSH to ${who}` : `${people(gone)} can't SSH to ${who} any more`,
        before: moves ? (many ? few(gone) || "No access" : few(was) || "Nobody") : create ? "No route" : "Works today", after: moves ? (many ? few(added) || "No access" : few(now) || "Nobody") : create ? "New route" : "Updated",
        picture: moves ? { type: "fan", left: fanLeft(many ? [] : minus(now, added), gone, added, iconOf(n)), right: { name: boxed(names), sub: "SSH", icon: "server" } } : many ? rowsOf(names.map((name) => ({ name, now: create ? "new route" : "updated", state: "new" }))) : opRows(first),
        say: moves ? `${cutAndLet(gone, added, "can't connect any more", "can connect after this")} Everyone else keeps their access.` : sentence(first[0]!.reason),
        ...rest(names),
      }, its, ["cloudflare-"], names);
    }
  }
  for (const op of take((x) => x.kind === "ssh-config")) {
    const a = obj(op.after), names = (k: string) => list(a[k]).map((x) => (typeof x === "string" ? x : str(obj(x).name)));
    const owner = [...names("added"), ...names("removed"), ...names("changed")].map((d) => home.get(flat(d))).find(Boolean);
    if (owner) {
      owner.ops.push(op);
      continue;
    }
    const rows = (["added", "removed", "changed"] as const).flatMap((k) => (names(k).length ? [{ name: cap(k), now: few(names(k).map(server)), ...(k === "removed" ? { state: "gone" as const } : { state: "new" as const }) }] : []));
    add(7, {
      tone: "change", tag: "SSH config", title: "The shared SSH config is updated",
      before: rows.length ? count(Number(obj(op.before).hosts ?? 0), "server") : "As it is now", after: rows.length ? count(Number(a.hosts ?? 0), "server") : "Updated",
      picture: rowsOf(rows.length ? rows : [{ name: "Its instructions", now: "updated", state: "new" }]), say: "Everyone who uses the shared config gets this the next time they pull it. It gives nobody access.",
    }, [op], []);
  }
  for (const group of groupBy(take(isPrivateName), (op) => op.action).values()) {
    for (const some of group.length > 2 ? [group] : group.map((x) => [x])) {
      const op = some[0]!, many = some.length > 1, gone = op.action === "delete", who = servers(some.map((x) => x.droplet ?? x.key.replace(/^A vpc-/, "")));
      const content = (v: Json | null) => str(obj(v).content), v = many ? "are" : "is", names = `The private name${many ? "s" : ""} of ${who}`;
      add(7, {
        tone: gone ? "gone" : "change", tag: "Address", title: gone ? `${names} ${v} removed` : op.action === "create" ? `${names} ${v} created` : `${names} point${many ? "" : "s"} to ${many ? "new addresses" : "a new address"}`,
        before: many ? (op.before ? "The old addresses" : "None") : content(op.before) || "None", after: many ? (gone ? "None" : "Their private addresses") : content(op.after) || "None",
        picture: rowsOf(some.map((x) => ({ name: x.key.replace(/^A /, ""), ...(content(x.before) ? { old: content(x.before) } : {}), now: content(x.after) || "removed", state: gone ? ("gone" as const) : ("new" as const) }))), say: sentence(op.reason),
      }, some, ["cloudflare-"]);
    }
  }

  // ---------- logins made by hand that the tool takes over ----------
  for (const op of take((x) => !!x.ids?.takeOver && !!x.ids.about)) {
    const t = JSON.parse(op.ids!.about!) as TakeOver;
    add(1, {
      tone: "access", tag: "Takes over", title: `The tool ${t.title}`, before: t.before, after: t.after,
      picture: rowsOf(t.changes.map(([name, old, now]) => ({ name: cap(name), old, now, state: "new" as const }))), say: t.say,
    }, [op], ["worker-login-taken-over"], [op.key]);
  }

  // ---------- sites and the paths on them ----------
  const hostOf = (op: PlanOp): string => (op.kind === "access-app" ? op.key.replace(/ \((?:duplicate|beyond|step) .*\)$/, "").split("/")[0]! : op.key.replace(/ \(duplicate .*\)$/, "").split(" ")[op.kind === "worker-domain" ? 0 : 1] ?? op.key);
  const siteOps = groupBy(take((op) => ["access-app", "tunnel-ingress", "dns-record", "worker-domain"].includes(op.kind)), hostOf);
  type Site = { host: string; ops: PlanOp[]; how: "gone" | "live" | "moves" | "dns"; where: string; from: string; front?: Audience; open: string[] };
  const sites: Site[] = [];
  const paths: Array<[string, PlanOp[]]> = [];
  const target = (op: PlanOp, side: "before" | "after"): string => {
    if (op.kind === "worker-domain") {
      const moved = /from Worker (\S+) to (\S+)$/.exec(op.reason);
      return `Worker ${side === "before" && moved ? moved[1] : str(obj(op.after).service) || (op.worker ?? "")}`.trim();
    }
    if (op.kind === "dns-record" && op.module === "workers") return "a placeholder record, for the zone's own rules";
    if (op.kind === "dns-record") return n.address(str(obj(op[side]).content));
    // Rules for one path of the site come before the one for the site itself.
    const rules = list(obj(op[side]).rules).map(obj), rule = rules.find((x) => !x.path) ?? rules[0] ?? obj(op[side]);
    return n.service(str(rule.service), op.droplet);
  };
  for (const [host, its] of siteOps) {
    const routes = its.filter((op) => op.kind === "tunnel-ingress" || op.kind === "worker-domain"), dns = its.filter((op) => op.kind === "dns-record"), apps = its.filter((op) => op.kind === "access-app");
    const lead = routes.length ? routes : dns;
    if (!lead.length) {
      for (const [where, xs] of groupBy(apps, (op) => op.key.replace(/ \((?:duplicate|beyond|step) .*\)$/, ""))) paths.push([where, xs]);
      continue;
    }
    const has = (a: Change) => lead.some((op) => op.action === a);
    // A name a Worker gives up while its site stays keeps a record (workers/second-names.ts), so it doesn't go offline.
    const kept = dns.find((op) => op.module === "workers" && op.action === "create");
    const to = lead.find((op) => op.action !== "delete") ?? kept, from = lead.find((op) => op.before !== null);
    // A record alone going or coming is a DNS change: the route may well answer still.
    const how = !routes.length ? "dns" : has("delete") && !to ? "gone" : has("create") && !from ? "live" : "moves";
    const front = apps.findLast((op) => op.action !== "delete" && op.key === host);
    sites.push({
      host, ops: its, how, where: to ? target(to, "after") : "", from: from ? target(from, "before") : "",
      ...(front ? { front: audience(front.after, n) } : {}),
      open: apps.filter((op) => op.action !== "delete" && op !== front && audience(op.after, n).open).map((op) => op.key.slice(host.length)),
    });
  }
  const pathOf = (where: string) => (where.includes("/") ? where.slice(where.indexOf("/")) : where);
  for (const group of groupBy(sites, (x) => JSON.stringify([x.how, x.front?.who ?? [], x.open])).values()) {
    // Two sites with one fate are two decisions; from three on, it is one decision about a list.
    for (const some of group.length > 2 ? [group] : group.map((x) => [x])) {
      const { host, how, front, open } = some[0]!, many = some.length > 1;
      const same = (k: "where" | "from") => (new Set(some.map((x) => x[k])).size === 1 ? some[0]![k] : "several servers");
      const where = same("where"), from = same("from");
      const its = some.flatMap((x) => x.ops), subject = many ? `${some.length} sites` : host;
      const guard = !front ? "" : front.open ? ", open to everyone" : front.who.includes(OUR_DEVICES) ? ", for our own devices" : front.who.length ? ", behind a login" : ", closed to everyone";
      const visitors = front && !front.open ? front.who : ["Visitors"];
      const lost = its.filter((op) => op.kind === "access-app" && op.action === "delete").length;
      const old = str(obj(its[0]!.before).content), now = str(obj(its[0]!.after).content);
      const card = {
        gone: {
          tone: "gone" as const, tag: "Goes away", title: `${subject} go${many ? "" : "es"} offline`, before: from ? `Served by ${from}` : "Works today", after: "Nothing answers",
          say: `The address${many ? "es stop" : " stops"} working${lost ? `, and so do${lost === 1 ? "es" : ""} ${lost === 1 ? "its access rule" : "the access rules on it"}` : ""}.`,
        },
        live: {
          tone: "new" as const, tag: "New", title: `${subject} go${many ? "" : "es"} live ${where.startsWith("a fixed ") ? "with" : "on"} ${where}${guard}`, before: "Nothing answers", after: `Served by ${where}${guard}`,
          say: front?.open ? "Anyone on the internet can open it." : front ? `Only ${few(front.who, 8) || "nobody"} can open it.` : `Requests go to ${where}.`,
        },
        moves: {
          tone: "change" as const, tag: "Site", title: from !== where && from && where ? `${subject} move${many ? "" : "s"} from ${from} to ${where}` : `The route to ${subject} changes`,
          before: from || "None", after: where || "Removed", say: sentence(its.find((op) => op.action !== "delete")?.reason ?? its[0]!.reason),
        },
        dns: {
          tone: its.every((op) => op.action === "delete") ? ("gone" as const) : ("change" as const), tag: "DNS",
          title: `The DNS record${many ? "s" : ""} of ${subject} ${many ? "are" : "is"} ${changesOf(its).length === 1 ? DONE[changesOf(its)[0]!] : "changed"}`,
          before: from || old || "None", after: where || now || "Removed", say: sentence(its[0]!.reason),
        },
      }[how];
      const right = { name: many ? subject : host.split(".")[0]!, sub: how === "gone" ? "offline" : many ? where : host.split(".").slice(1).join("."), icon: "page" as const };
      const picture: Picture = many
        ? rowsOf(some.map((x) => ({ name: x.host, now: how === "gone" ? "offline" : x.where || "removed", state: how === "gone" || !x.where ? "gone" : "new" })))
        : how === "gone" ? { type: "fan", left: [{ name: "Visitors", icon: "globe", state: "gone" }], right: { ...right, state: "gone" } }
        : how === "live" ? { type: "fan", left: front?.open ? [{ name: EVERYONE, icon: "globe", state: "risk" }] : fanLeft([], [], visitors, (x) => (x === "Visitors" ? "globe" : iconOf(n)(x))), right: { ...right, state: "new" } }
        : rowsOf([{ name: how === "dns" ? "Points to" : "Served by", ...(from ? { old: from } : {}), now: where || "removed", state: where ? "new" : "gone" }]);
      add(how === "gone" ? 0 : how === "live" ? 4 : 3, {
        ...card, picture, ...(open.length ? { note: `Open to everyone without a login: ${few(open)}.` } : {}),
      }, its, ["cloudflare-", "hostname-", "worker-"], some.map((x) => x.host));
    }
  }
  /** `all`: every address of a login that several paths share. */
  type Path = { where: string; all: string[]; ops: PlanOp[]; is: PlanOp | undefined; was: Audience; now: Audience };
  const rules = paths.map(([where, its]): Path => {
    // A login that also waits for a key has a second op, with who gets in at the end.
    const is = its.find((op) => op.action !== "delete"), last = its.findLast((op) => op.action !== "delete");
    const shared = last?.ids?.paths ?? its.find((op) => op.ids?.paths)?.ids?.paths, host = where.split("/")[0]!;
    return { where, all: shared ? (JSON.parse(shared) as string[]).map((p) => host + p) : [where], ops: its, is, was: audience((is ?? its[0]!).before, n), now: audience(last?.after ?? null, n, is?.reason) };
  });
  for (const group of groupBy(rules, (x) => JSON.stringify([!x.is, x.is?.before === null, x.was, x.now])).values()) {
    // As with sites: from three on, the same rule on many addresses is one decision.
    for (const some of group.length > 2 ? [group] : group.map((x) => [x])) {
      const { is, was, now } = some[0]!, its = some.flatMap((x) => x.ops), op = is ?? its[0]!, many = some.length > 1;
      const addresses = some.flatMap((x) => x.all), hosts = uniq(addresses.map((x) => x.split("/")[0]!)), ends = uniq(addresses.map(pathOf));
      // One login for several paths reads as they do, each by its name.
      const alone = !many && some[0]!.all.length > 1;
      const where = alone ? `${and(ends)} on ${hosts[0]}` : !many ? some[0]!.where : hosts.length === 1 ? `${addresses.length} paths on ${hosts[0]}` : ends.length === 1 && ends[0]!.startsWith("/") ? `${ends[0]} on ${hosts.length} sites` : `${addresses.length} addresses`;
      const gone = minus(was.who, now.who), added = minus(now.who, was.who), kept = minus(now.who, added);
      const create = !!is && op.before === null, end = alone ? `${ends.length} paths` : pathOf(where), v = many || alone ? "" : "s", ends_ = (many || alone) && ends.length > 1;
      const right = (state?: "risk" | "gone") => ({ name: many ? `${addresses.length} addresses` : end === where ? where.split(".")[0]! : lastPart(end), sub: !is ? "no rule of its own" : now.open ? "no login" : now.noLogin ? "some skip the login" : "login needed", icon: now.open ? ("open" as const) : ("lock" as const), ...(state ? { state } : {}) });
      const facts = many ? { facts: [["Addresses", and(addresses)] as [string, string]] } : {};
      const subjects = [...hosts, ...addresses];
      if (is && now.open && !was.open) {
        add(1, {
          tone: "access", tag: "Opens up", title: `Anyone can open ${where}, with no login`, before: create ? "The site's own rules" : few(was.who) || "Nobody", after: "Everyone, no login",
          picture: { type: "fan", left: fanLeft(minus(was.who, [EVERYONE]), [], [EVERYONE], iconOf(n), "risk"), right: right("risk") },
          say: "Anyone on the internet gets through after this, without signing in.", ...facts,
        }, its, ["cloudflare-", "worker-"], subjects);
        continue;
      }
      // Only which paths it is for, not who gets in (workers/logins.ts planShared).
      const regroups = !many && !!is && its.some((x) => / (?:comes?|leaves?) (?:to )?it/.test(x.reason));
      const title = !is ? (was.open ? `${where} ${ends_ ? "are" : "is"} no longer open to everyone by ${ends_ ? "their" : "its"} own rule` : `${where} lose${ends_ ? "" : "s"} ${ends_ ? "their" : "its"} own access rule`)
        : create ? (now.who.length ? `${where} get${ends_ ? "" : "s"} ${ends_ ? "their" : "its"} own access rule` : `Nobody can open ${where}`)
        : was.open ? `${where} need${ends_ ? "" : v || "s"} a login after this`
        : gone.length && added.length ? `${people(gone)} can't open ${where} any more, and ${people(added)} can`
        : added.length ? `${people(added)} can open ${where}` : gone.length ? `${people(gone)} can't open ${where} any more` : regroups ? `The paths of a login on ${hosts[0]} change` : `The access rule of ${where} is put back as the files say`;
      const rows = fieldRows(op);
      add(2, {
        tone: "access", tag: "Access", title,
        before: create ? "The site's own rules" : few(was.who) || "As it is now", after: is ? few(now.who) || "Nobody" : "The rest of the site's rules",
        picture: !is ? { type: "fan", left: was.who.length ? fanLeft([], was.who, [], iconOf(n)) : [{ name: "Its rule", icon: "lock", state: "gone" }], right: right("gone") }
          : now.who.length || gone.length ? { type: "fan", left: fanLeft(kept, gone, added, iconOf(n)), right: right() } : rowsOf(rows.length ? rows : [{ name: where, now: "changed", state: "new" }]),
        say: !is ? "The rules for the rest of the site decide who gets through after this."
          : [kept.length && !create ? `${few(kept, 8)} keep${s(kept)} access.` : "", cutAndLet(gone, added, "can't get through any more", create ? "can get through" : "can get through after this")].filter(Boolean).join(" ") + (regroups ? ` ${sentence(its.findLast((x) => x.action !== "delete")!.reason)}` : "") || sentence(op.reason),
        ...facts,
      }, its, ["cloudflare-", "worker-"], subjects);
    }
  }

  // ---------- which servers reach which port ----------
  const ports = (v: Json | null): Map<string, string[]> => {
    const m = new Map<string, string[]>();
    for (const r of list(obj(v).inbound_rules).map(obj)) {
      const src = obj(r.sources), proto = str(r.protocol), port = str(r.ports);
      const label = proto === "icmp" ? "Ping" : `${port === "0" || port === "all" || port === "1-65535" ? "Every port" : `Port ${port}`}${proto === "tcp" ? "" : ` (${proto.toUpperCase()})`}`;
      const from = [...list(src.addresses).map((a) => n.address(str(a))), ...list(src.droplet_ids).map((i) => n.serverById(i)), ...list(src.tags).map((t) => `servers tagged ${str(t)}`), ...list(src.load_balancer_uids).map(() => "a load balancer"), ...list(src.kubernetes_ids).map(() => "a Kubernetes cluster")];
      m.set(label, uniq([...(m.get(label) ?? []), ...from]).sort());
    }
    return m;
  };
  const walls = take((x) => x.kind === "firewall").map((op) => {
    const was = ports(op.before), now = ports(op.after);
    const labels = uniq([...was.keys(), ...now.keys()]).filter((p) => String(was.get(p) ?? "") !== String(now.get(p) ?? ""));
    const opens = labels.filter((p) => p !== "Ping" && now.get(p)?.includes(EVERYONE) && !was.get(p)?.includes(EVERYONE));
    return { op, name: op.droplet ?? op.key.replace(/^infra-/, ""), was, now, labels, opens };
  });
  const sameWall = (w: (typeof walls)[number]) => JSON.stringify([w.op.action === "update" && !!w.op.before ? w.labels.map((p) => [p, w.was.get(p), w.now.get(p)]) : w.op.action, w.opens]);
  const wallTopics = ["firewall-", "cross-region"];
  for (const some of [...groupBy(walls, sameWall).values()].flatMap((g) => (g.length > 2 ? [g] : g.map((x) => [x])))) {
    const { op, was, now, labels, opens } = some[0]!, many = some.length > 1, me = servers(some.map((w) => w.name)), v = many ? "" : "s";
    const base = { its: some.map((w) => w.op), topics: wallTopics, names: some.map((w) => w.name) };
    const facts = rest(some.map((w) => server(w.name)));
    if (op.action === "delete" || !op.before) {
      const create = op.action !== "delete", table = create ? now : was;
      add(opens.length ? 1 : create ? 3 : 0, {
        tone: opens.length ? "access" : create ? "access" : "gone", tag: opens.length ? "Opens up" : create ? "Network" : "Goes away",
        title: create ? `${me} get${v} ${many ? "their" : "its"} own firewall${many ? "s" : ""}${opens.length ? `, with ${few(opens.map((p) => p.toLowerCase()))} open to everyone` : ""}` : `${me} lose${v} ${many ? "their own firewalls" : "its own firewall"}`,
        before: create ? "No firewall of its own" : count(was.size, "port rule"), after: !create ? "No firewall of its own" : many ? "Only the ports in the files" : few([...now.keys()].filter((p) => p !== "Ping")) || "Nothing gets in",
        picture: many ? rowsOf(some.map((w) => ({ name: server(w.name), now: few([...(create ? w.now : w.was).keys()].filter((p) => p !== "Ping"), 3) || "nothing", state: create ? ("new" as const) : ("gone" as const) }))) : rowsOf([...table].map(([p, who]) => ({ name: p, now: few(who, 3), state: create ? ("new" as const) : ("gone" as const) }))),
        say: create ? "Only what is listed here gets in through this firewall. An older firewall on the same server still adds its own rules." : "Only the server's other firewalls, if it has any, protect it after this.", ...facts,
      }, base.its, base.topics, base.names);
      continue;
    }
    if (labels.length === 1) {
      const p = labels[0]!, a = was.get(p) ?? [], b = now.get(p) ?? [], gone = minus(a, b), added = minus(b, a), kept = minus(b, added), open = opens.length > 0;
      const port = p.toLowerCase(), names = (xs: string[]) => (xs.length <= 2 ? and(xs) : `${xs.length} ${xs.every((x) => n.isServer(x)) ? "servers" : "addresses"}`), no = gone.length ? `${names(gone)} no longer can` : "";
      add(open ? 1 : 3, {
        tone: "access", tag: open ? "Opens up" : "Network",
        title: open ? `Anyone on the internet can reach ${me} on ${port}` : added.length ? `${names(added)} can reach ${me} on ${port}${no ? `, and ${no}` : ""}` : `${names(gone)} can't reach ${me} on ${port} any more`,
        before: few(a) || "Closed", after: few(b) || "Closed",
        picture: { type: "fan", left: fanLeft(kept, gone, added, iconOf(n), open ? "risk" : "new"), right: { name: boxed(some.map((w) => server(w.name))), sub: port, icon: "server", ...(open ? { state: "risk" as const } : {}) } },
        say: [kept.length ? `${few(kept, 8)} keep${s(kept)} access.` : "", cutAndLet(gone, added, kept.length + gone.length + added.length === 1 || gone.length === 1 ? "is cut off" : "are cut off", added.length === 1 ? "is let in" : "are let in")].filter(Boolean).join(" "), ...facts,
      }, base.its, base.topics, base.names);
      continue;
    }
    const rows: PictureRow[] = labels.map((p) => ({ name: p, old: few(was.get(p) ?? [], 3) || "closed", now: few(now.get(p) ?? [], 3) || "closed", state: now.has(p) ? "new" : "gone" }));
    if (JSON.stringify(obj(op.before).outbound_rules) !== JSON.stringify(obj(op.after).outbound_rules)) rows.push({ name: "Outgoing traffic", now: "changes", state: "new" });
    add(opens.length ? 1 : 3, {
      tone: "access", tag: opens.length ? "Opens up" : "Network",
      title: opens.length ? `Anyone on the internet can reach ${me} on ${few(opens.map((p) => p.toLowerCase()))}` : labels.length ? `Who can reach ${me} changes on ${count(labels.length, "port")}` : `The firewall of ${me} is put back as the files say`,
      before: labels.length ? few(labels.filter((p) => was.has(p))) || "Closed" : "Differs from the files", after: labels.length ? few(labels.filter((p) => now.has(p))) || "Closed" : "As the files say",
      picture: rowsOf(rows.length ? rows : [{ name: op.key, now: "changed", state: "new" }]), say: labels.length ? "Each line is a port, with who gets in today and who gets in after this." : sentence(op.reason), ...facts,
    }, base.its, base.topics, base.names);
  }
  for (const op of take((x) => x.kind === "gateway-rule")) {
    const m = /^infra-sync: warp (\S+) (\S+?)(?: \(duplicate .*\))?$/.exec(op.key), port = m?.[2]?.replace(/\/tcp$/, "").replace(/\/udp$/, " (UDP)") ?? "", me = server(m?.[1] ?? op.droplet ?? op.key);
    const who = (v: Json | null): string[] => {
      const id = str(obj(v).identity), staff = /@([^@]+?)\$?"$/.exec(id)?.[1];
      return id.includes("matches") && staff ? [`Everyone at ${staff.replace(/\[\.\]/g, ".")}`] : [...id.matchAll(/"([^"]+)"/g)].map((x) => n.person(x[1]!));
    };
    const was = who(op.before), now = who(op.after), gone = minus(was, now), added = minus(now, was), kept = minus(now, added);
    const at = port ? `${me} on port ${port}` : me, same = !gone.length && !added.length;
    add(op.action === "delete" ? 2 : 3, {
      tone: "access", tag: "Access",
      title: same ? `The WARP rule for ${at} is updated` : added.length ? `${people(added)} can reach ${at} over WARP${gone.length ? `, and ${people(gone)} no longer can` : ""}` : `${people(gone)} can't reach ${at} over WARP any more`,
      before: few(was) || "Nobody", after: few(now) || "Nobody",
      picture: { type: "fan", left: fanLeft(kept, gone, added, iconOf(n)), right: { name: me, sub: port ? `port ${port}` : "WARP", icon: "server" } },
      say: [kept.length ? `${few(kept, 8)} keep${s(kept)} access.` : "", cutAndLet(gone, added, "can't connect any more", "can connect with WARP on")].filter(Boolean).join(" "),
    }, [op], ["cloudflare-"]);
  }

  monitoring(deltas, take, add, server, servers);
  onCall(take((op) => op.kind === "on-call-policy"), n, add);

  // ---------- everything else, plainly ----------
  for (const op of take((x) => x.kind === "waf-rule")) {
    const does = op.action as Change;
    add(3, {
      tone: "access", tag: "Network", title: does === "create" ? `${op.key} blocks addresses that hide a slash` : does === "delete" ? `${op.key} stops blocking addresses that hide a slash` : `The hidden-slash block on ${op.key} is updated`,
      before: does === "create" ? "Not blocked" : "Blocked", after: does === "delete" ? "Not blocked" : does === "create" ? "Blocked" : "Updated", picture: rowsOf([{ name: "Block on hidden slashes", now: does === "delete" ? "removed" : does === "create" ? "added" : "updated", state: does === "delete" ? "gone" : "new" }]),
      say: "The block stops requests that use an encoded slash to get around a login on part of a site.",
    }, [op], ["cloudflare-waf"]);
  }
  for (const its of groupBy(take(() => true), (op) => `${op.provider} ${op.kind} ${op.action}`).values()) {
    const op = its[0]!, does = op.action as Change, [one, many] = KIND[op.kind], rows = its.length === 1 ? fieldRows(op) : [];
    add(does === "delete" ? 0 : 7, {
      tone: does === "delete" ? "gone" : does === "create" ? "new" : "change", tag: does === "delete" ? "Goes away" : "Other", title: its.length === 1 ? `The ${one} ${opName(op)} is ${DONE[does]}` : `${count(its.length, one, many)} are ${DONE[does]}`,
      before: does === "create" ? "None" : rows.length === 1 ? (rows[0]!.old ?? "None") : "As it is now", after: does === "delete" ? "Removed" : rows.length === 1 ? rows[0]!.now! : cap(DONE[does]), picture: rows.length ? rowsOf(rows) : opRows(its), say: sentence(op.reason),
    }, its, []);
  }

  return out
    .sort((a, b) => a.rank - b.rank)
    .map(({ built, ops: its }) => ({ about: { ...built.about, names: new Set([...built.about.names, ...its.flatMap((op) => op.droplet ?? [])]) }, card: { ...built.card, ops: its.map(opView) } }));
}

const opRows = (its: readonly PlanOp[]): Picture => rowsOf(its.map((op) => ({ name: its.length > 1 && new Set(its.map((x) => x.kind)).size > 1 ? `${cap(KIND[op.kind][0])}` : opName(op), now: op.action === "report" ? "shown" : DONE[op.action], state: op.action === "delete" ? ("gone" as const) : ("new" as const) })));
/** A tool's reason as a sentence. */
const sentence = (reason: string): string => cap(reason) + (/[.!?]$/.test(reason) ? "" : ".");

// ---------- monitoring ----------

type Take = (pick: (op: PlanOp) => boolean) => PlanOp[];
type Add = (rank: number, card: Omit<PlanCard, "ops">, its: PlanOp[], topics: string[], names?: string[]) => unknown;

/** What each check watches, to follow "alerts on". */
const CHECK: Record<string, string> = {
  http_unavailable: "the site being down", http_5xx: "5xx errors", brand_unreachable: "the site being unreachable from outside", http_4xx_spike: "4xx spikes", container_restart: "container restarts", restart_loop: "restart loops",
  memory_high: "high memory", agent_silent: "a silent agent", flapping: "repeating problems", scheduled_job: "failed scheduled jobs", worker_crash: "Worker crashes", schedule_removed: "removed schedules",
};
const COLLECT: Record<string, string> = {
  host_metrics: "Server load", docker_events: "Container events", container_logs: "Container logs", gunicorn_logs: "Web server logs", "traces.enabled": "Traces", "traces.slow_request_seconds": "A request is slow after", "local_recording.enabled": "Recording on the server", "local_recording.max_mb": "Recording limit",
};
const LEAF: Record<string, string> = { min_ratio: "share of requests", min_errors: "errors needed", duration_minutes: "after", window_minutes: "looks back", minutes: "after", restarts: "restarts needed", failures: "failures needed", severity: "severity" };

function settingRow(path: string, before: unknown, after: unknown): PictureRow {
  const parts = path.split("."), leaf = parts.at(-1)!;
  const say = (v: unknown): string => (v === undefined ? "none" : v === true ? "On" : v === false ? "Off" : typeof v !== "number" ? String(v) : leaf === "min_ratio" ? `${+(v * 100).toFixed(2)}%` : /minutes$/.test(leaf) ? `${v} min` : leaf === "max_mb" ? `${v} MB` : leaf === "slow_request_seconds" ? `${v} s` : String(v));
  const check = parts[0] === "checks" ? CHECK[parts[1]!] : undefined;
  const name = check ? (leaf === "enabled" ? `Alert on ${check}` : `${cap(check)}: ${LEAF[leaf] ?? leaf.replace(/_/g, " ")}`)
    : parts[0] === "diagnostics" ? (COLLECT[parts.slice(1).join(".")] ?? parts.slice(1).join(" ").replace(/_/g, " "))
    : path === "incident.recovery_minutes" ? "An incident closes after" : path.replace(/[._]/g, " ");
  return { name, old: say(before), now: say(after), state: after === false || after === undefined ? "gone" : "new" };
}

function monitoring(deltas: readonly MonitoringDelta[], take: Take, add: Add, server: (d: string) => string, servers: (ds: string[]) => string): void {
  // Held, exempt and unreadable ones are no change: view.ts lists them apart.
  const live = deltas.filter((d) => !d.frozen && ["added", "changed", "removed"].includes(d.kind));
  const label = (d: MonitoringDelta) => d.label ?? d.node;
  const signature = ({ node: _n, label: _l, service, oldService, ...x }: MonitoringDelta) => JSON.stringify([x, service !== oldService]);
  const own = (op: PlanOp, d: MonitoringDelta) => op.provider === "monitoring" && (op.key === d.node || op.key === d.service || op.key === d.oldService);
  for (const group of groupBy(live, signature).values()) {
    const d = group[0]!, names = group.map(label), who = names.length === 1 && d.label ? d.label : servers(names);
    const its = take((op) => group.some((x) => own(op, x)));
    const entries = Object.entries(d.settings);
    // A check that is off has no use for its limits.
    const off = new Set(entries.filter(([p, v]) => p.endsWith(".enabled") && v.after === false).map(([p]) => p.slice(0, -".enabled".length)));
    const rows = entries.filter(([p]) => p.endsWith(".enabled") || !off.has(p.slice(0, p.lastIndexOf(".")))).map(([p, v]) => settingRow(p, v.before, v.after));
    const mode = (m?: string) => (m === "shadow" ? "Off (shadow mode)" : m === "live" ? "On" : "none");
    if (d.oldMode !== d.newMode) rows.unshift({ name: "Tells people", old: mode(d.oldMode), now: mode(d.newMode), state: d.newMode === "live" ? "new" : "gone" });
    if (d.oldOwnerSetId !== d.newOwnerSetId) rows.push({ name: "Who is told", now: "changes", state: "new" });
    if (d.oldPin !== d.newPin) rows.push({ name: "Agent version", old: d.oldPin ?? "none", now: d.newPin ?? "none", state: d.newPin ? "new" : "gone" });
    if (d.oldEnv !== d.newEnv) rows.push({ name: "Environment", old: d.oldEnv ?? "none", now: d.newEnv ?? "none", state: "new" });
    if (d.oldService && d.service !== d.oldService) rows.push({ name: "Counts as part of", old: server(d.oldService), now: server(d.service ?? ""), state: "new" });
    for (const [path, name] of [["hosts", "Addresses it watches"], ["workloads", "Containers it watches"]] as const) if (d.changedPaths.includes(path)) rows.push({ name, now: "change", state: "new" });
    const only = rows.length === 1 ? rows[0]! : undefined;
    const quiet = entries.length === 1 && rows.length === 1 && /^checks\.(\w+)\.enabled$/.exec(entries[0]![0]);
    const title = d.kind === "added" ? `Monitoring starts on ${who}` : d.kind === "removed" ? `Monitoring stops on ${who}`
      : quiet ? `${who} ${off.size ? "stop" : "start"}${names.length === 1 ? "s" : ""} alerting on ${CHECK[quiet[1]!] ?? quiet[1]}`
      : only?.name === "Tells people" ? (d.newMode === "live" ? `Problems on ${who} start telling people` : `Problems on ${who} stop telling people`)
      : only?.name === "Agent version" ? `${who} get${names.length === 1 ? "s" : ""} monitoring agent ${d.newPin ?? ""}`.trim()
      : rows.length ? `${rows.length === 1 ? "A monitoring setting" : `${rows.length} monitoring settings`} change${rows.length === 1 ? "s" : ""} on ${who}` : `Monitoring on ${who} is updated`;
    const token = { add: `is added so that the agent can be installed`, replace: `is replaced by its new identity`, remove: `is removed once the agent is gone`, retain: "", unchanged: "", unknown: "" }[d.installer];
    add(d.kind === "removed" ? 0 : 5, {
      tone: d.kind === "removed" ? "gone" : d.kind === "added" ? "new" : "change", tag: d.kind === "removed" ? "Goes away" : "Alerts", title,
      before: d.kind === "added" ? "Not monitored" : d.kind === "removed" ? "Monitored" : few(rows.flatMap((r) => (r.old === undefined ? [] : `${r.name}: ${r.old}`)), 2) || "As it is now",
      after: d.kind === "added" ? `Monitored${d.newMode === "shadow" ? ", telling nobody yet" : ""}` : d.kind === "removed" ? "Not monitored" : few(rows.map((r) => `${r.name}: ${r.now}`), 2) || "Updated",
      picture: d.kind === "changed" && rows.length ? rowsOf(rows) : rowsOf(names.map((x) => ({ name: server(x), now: d.kind === "removed" ? "not monitored" : d.kind === "added" ? "monitored" : "updated", state: d.kind === "removed" ? ("gone" as const) : ("new" as const) }))),
      say: d.kind === "added" ? (d.newMode === "shadow" ? "Problems are recorded, and nobody is told until it goes live." : "Problems there tell the owners.") : d.kind === "removed" ? "Nobody is told about problems there after this." : quiet ? (off.size ? "Those stay quiet after this." : "Those tell the owners after this.") : "Each line shows the setting today and after this.",
      ...rest(names.map(server)),
      ...(token ? { note: `SSH: the ${INSTALLER_TOKEN} token ${token}.` } : {}),
      ...(its.length ? {} : { preview: true as const }),
    }, its, ["monitoring-", "agent-"], names);
  }

  for (const its of groupBy(take((op) => op.provider === "monitoring"), (op) => `${op.kind} ${op.action} ${op.kind === "agent-record" ? "" : op.reason}`).values()) {
    const op = its[0]!, does = op.action as Change, names = its.map(opName), who = names.length === 1 && op.worker ? names[0]! : servers(names);
    const version = (v: Json | null) => str(obj(v).version);
    const text: Record<string, [string, string, string, string]> = {
      "agent-installation": [does === "create" ? `The monitoring agent is installed on ${who}` : does === "delete" ? `The monitoring agent is removed from ${who}` : `The monitoring agent on ${who} is updated`, does === "create" ? "No agent" : version(op.before) ? `Agent ${version(op.before)}` : "Agent running", does === "delete" ? "No agent" : version(op.after) && version(op.after) !== version(op.before) ? `Agent ${version(op.after)}` : "Agent with new settings", does === "delete" ? "Monitoring no longer gets the server's own health from it." : "The agent sends the server's own health to monitoring."],
      "monitoring-worker": /^retire/i.test(op.reason)
        ? [`Monitoring lets go of ${who}`, "Listed in monitoring", "No longer listed", "Nobody is told about problems there by the monitoring service after this."]
        : [`Monitoring of ${who} is brought up to date`, "The settings it runs now", "The settings in the files", "The monitoring service gets the settings in the files. Nothing changes on the servers."],
      "monitoring-worker-code": ["The monitoring service itself is updated", "The version running now", "The reviewed version", sentence(op.reason)],
      "agent-record": [`Monitoring's own records for ${who} are tidied`, "An old record", "Tidied", "Bookkeeping only. Nothing changes on the server."],
    };
    const [title, before, after, say] = text[op.kind]!;
    add(5, {
      tone: does === "delete" && op.kind === "agent-installation" ? "gone" : "change", tag: "Alerts", title, before, after, say,
      picture: rowsOf(its.map((x) => ({ name: server(opName(x)), ...(version(x.before) && version(x.after) && version(x.before) !== version(x.after) ? { old: version(x.before), now: version(x.after) } : { now: op.kind === "agent-installation" && does !== "delete" ? version(x.after) || DONE[does] : DONE[does] }), state: does === "delete" ? ("gone" as const) : ("new" as const) }))),
    }, its, ["monitoring-", "agent-"], names);
  }
}

// ---------- who is paged ----------

function onCall(ops: readonly PlanOp[], n: Names, add: Add): void {
  interface Step { when: string; who: string[] }
  const steps = (v: Json | null): Step[] => {
    let minutes = 0;
    return list(obj(v).rules).map(obj).map((r) => {
      const when = minutes ? `After ${minutes} minutes` : "Straight away";
      minutes += Number(r.escalateAfterInMinutes ?? 0);
      return { when, who: list(r.users).map((u) => n.person(str(u))) };
    });
  };
  const services = (op: PlanOp) => (/owner set of (.+?)(?: has no on-call policy)?$/.exec(op.reason)?.[1] ?? "").split(", ").filter(Boolean);
  const severity = (op: PlanOp) => (op.key.includes(":") ? op.key.split(":")[1]! : "critical");
  const said = (xs: Step[]) => xs.map((x) => few(x.who, 2) || "nobody yet").join(", then ");
  // The severities of one owner set usually change together, and then they are one change.
  for (const its of groupBy(ops, (op) => JSON.stringify([op.key.split(":")[0], op.action, steps(op.before).map((x) => x.who), steps(op.after).map((x) => x.who)])).values()) {
    const op = its[0]!, was = steps(op.before), now = steps(op.after), names = services(op).map((x) => n.server(x));
    const of = names.length ? (names.length <= 2 ? and(names) : `${names.length} services`) : "one group of owners", kinds = its.map(severity);
    const first = [was[0]?.who ?? [], now[0]?.who ?? []] as const, added = minus(first[1], first[0]), gone = minus(first[0], first[1]);
    const title = op.action === "delete" ? `The on-call plan of ${of} is removed`
      : op.before === null ? `${of} get${names.length === 1 ? "s" : ""} an on-call plan`
      : added.length && gone.length ? `${people(added)} ${added.length === 1 ? "is" : "are"} paged first for ${of}, instead of ${people(gone)}`
      : added.length ? `${people(added)} ${added.length === 1 ? "is" : "are"} paged first for ${of} too`
      : gone.length ? `${people(gone)} ${gone.length === 1 ? "is" : "are"} no longer paged first for ${of}` : `The on-call plan of ${of} is updated`;
    const rows = Array.from({ length: Math.max(was.length, now.length) }, (_, i): PictureRow => {
      const old = was[i] && (few(was[i]!.who, 3) || "nobody yet"), next = now[i] ? few(now[i]!.who, 3) || "nobody yet" : "nobody";
      return { name: (now[i] ?? was[i])!.when, ...(old !== undefined && op.before !== null ? { old } : {}), now: next, ...(old === next ? {} : { state: now[i] ? ("new" as const) : ("gone" as const) }) };
    });
    add(6, {
      tone: op.action === "delete" ? "gone" : "change", tag: "On call", title, before: said(was) || "No plan", after: said(now) || "No plan", picture: rowsOf(rows),
      say: `This is for ${kinds.length === 3 ? "every incident" : `${and(kinds)} incidents`}.`,
      ...(names.length > 2 ? { facts: [["Services", and(names)] as [string, string]] } : {}),
    }, its, ["oneuptime-"], [...services(op), ...list(obj(op.after).rules).flatMap((r) => list(obj(r).users).map(str))]);
  }
}
