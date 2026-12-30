import { describe, expect, it } from "vitest";
import { KNOWN_AFTER_CREATE } from "../../src/core/constants.js";
import type { PlanOp } from "../../src/core/plan.js";
import type { MonitoringDelta } from "../../src/monitoring/preview.js";
import { buildCards } from "../../src/output/cards.js";
import { KIND_LABEL } from "../../src/output/common.js";
import { count, type Picture } from "../../src/output/plan-view.js";
import { op } from "./fixtures.js";
import { app, bypass, CHANGES, delta, firewall, NAMES, people, tcp, TOKEN } from "./plan-fixtures.js";

const cards = (ops: PlanOp[], deltas: MonitoringDelta[] = []) => buildCards(ops, deltas, NAMES).map((b) => b.card);
const one = (ops: PlanOp[], deltas: MonitoringDelta[] = []) => {
  const xs = cards(ops, deltas);
  expect(xs).toHaveLength(1);
  return xs[0]!;
};
/** What a drawing marks: "+Dana", "-Ben", "!Everyone". */
const marks = (p: Picture) => (p.type === "fan" ? p.left.flatMap((x) => (x.state ? `${{ new: "+", gone: "-", risk: "!" }[x.state]}${x.name}` : [])) : p.rows.map((r) => `${r.name}: ${r.old === undefined ? "" : `${r.old} -> `}${r.now}`));

describe("cards", () => {
  it("puts every change on exactly one card, whatever its kind and action, even with nothing known about it", () => {
    const kinds = Object.keys(KIND_LABEL) as Array<PlanOp["kind"]>;
    const provider = (k: PlanOp["kind"]): PlanOp["provider"] => (/^(agent|monitoring)/.test(k) ? "monitoring" : k === "on-call-policy" || k === "team-member" ? "oneuptime" : "cloudflare");
    const ops = [
      ...kinds.flatMap((kind) => (["create", "update", "delete"] as const).map((action) => op({ kind, provider: provider(kind), key: `${kind}-${action}.example.com`, action, before: action === "create" ? null : {}, after: action === "delete" ? null : {} }))),
      ...Object.values(CHANGES),
    ];
    const made = cards(ops, [delta({ kind: "added" })]);
    expect(made.flatMap((c) => c.ops)).toHaveLength(ops.length);
    for (const c of made) {
      expect(c.title && c.say && c.before && c.after).toBeTruthy();
      expect(JSON.stringify(c)).not.toMatch(/undefined|\[object|NaN/);
      expect(c.picture.type === "fan" ? c.picture.left.length : c.picture.rows.length).toBeGreaterThan(0);
    }
  });

  it("counts several of any kind in good English", () => {
    const several = (kind: PlanOp["kind"]) => cards([1, 2].map((i) => op({ kind, key: `x${i}`, action: "create", before: null, after: {} }))).map((c) => c.title).join();
    expect(several("warp-include")).toBe("2 WARP addresses are created");
    expect(["address", "policy", "key", "box", "branch", "host"].map((w) => count(2, w))).toEqual(["2 addresses", "2 policies", "2 keys", "2 boxes", "2 branches", "2 hosts"]);
    for (const kind of Object.keys(KIND_LABEL) as Array<PlanOp["kind"]>) expect(several(kind), kind).not.toMatch(/ss?ss\b|[^aeiou]ys\b/);
  });

  it("is about people, not records: the SSH group, its target and its route are one card", () => {
    const c = one([CHANGES.target, CHANGES.sshApp, op({ kind: "access-app", key: "ssh-db.example.com", action: "update", droplet: "db.example.com", before: {} })]);
    expect(c).toMatchObject({ title: "Ben loses SSH to db, and Dana gets it", before: "Asha, Ben and Chris", after: "Asha, Chris and Dana" });
    expect(marks(c.picture)).toEqual(["-Ben", "+Dana"]);
    expect(c.ops).toHaveLength(3);
  });

  it("says who reaches a new staging address, and which Worker serves it", () => {
    const host = "staging.example.com";
    const lock = { policies: [{ name: "devices", decision: "non_identity", include: [{ device_posture: { integration_uid: "x" } }], precedence: 1 }] };
    const c = one([
      op({ kind: "access-app", key: host, worker: "site-web", after: lock }),
      op({ kind: "worker-domain", key: host, worker: "site-web", after: { service: "site-web-staging" } }),
    ]);
    expect(c).toMatchObject({ title: "staging.example.com goes live on Worker site-web-staging, for our own devices", say: "Only Our own devices (WARP) can open it." });
  });

  it("a second name that is given up isn't called offline: a placeholder takes its place", () => {
    const c = one([
      op({ module: "workers", kind: "worker-domain", key: "example.com", action: "delete", worker: "site-web", before: { service: "site-web" }, after: null }),
      op({ module: "workers", kind: "dns-record", key: "AAAA example.com", worker: "site-web", after: { content: "100::" }, reason: "a proxied placeholder keeps the zone's rules working there" }),
    ]);
    expect(c.title).toBe("example.com moves from Worker site-web to a placeholder record, for the zone's own rules");
    expect(c.say).toContain("placeholder");
  });

  it("makes one card of the same SSH change on many servers, and names them all", () => {
    const access = CHANGES.target.sshAccess!;
    const c = one(["shop", "db", "worker"].map((x) => ({ ...CHANGES.target, key: `${x}.example.com`, droplet: `${x}.example.com`, sshAccess: access })));
    expect(c.title).toBe("Ben loses SSH to db, shop and worker, and Dana gets it");
    expect(c.picture).toMatchObject({ right: { name: "3 servers" } });
    expect(c.facts).toBeUndefined();
  });

  it("names five servers in a title, and from six on four with the rest on the card", () => {
    const wall = (x: string) => ({ ...CHANGES.firewall, key: `infra-${x}`, droplet: `${x}.example.com` });
    expect(one(["a", "b", "c", "d", "e"].map(wall)).title).toBe("worker-3 can reach a, b, c, d and e on port 5432, and tools no longer can");
    expect(one(["a", "b", "c", "d", "e", "f"].map(wall))).toMatchObject({
      title: "worker-3 can reach a, b, c, d and 2 more servers on port 5432, and tools no longer can",
      picture: { right: { name: "6 servers" } }, facts: [["Servers", "a, b, c, d, e and f"]],
    });
  });

  it("says when root login goes, and when nobody is left", () => {
    const with_ = (before: string[], after: string[], user = "ubuntu") => one([{ ...CHANGES.target, sshAccess: { before: { emails: before, usernames: ["root", "ubuntu"] }, after: { emails: after, usernames: after.length ? [user] : [] } } }]);
    expect(with_(["asha@example.com"], ["asha@example.com"])).toMatchObject({ title: "SSH to db as root goes away", after: "Asha as ubuntu only" });
    expect(with_(["asha@example.com"], []).title).toBe("Nobody can SSH to db any more");
  });

  it("keeps two people apart who would read the same", () => {
    const c = one([{ ...CHANGES.target, sshAccess: { before: { emails: [], usernames: [] }, after: { emails: ["asha@example.com", "asha@example.org"], usernames: ["ubuntu"] } } }]);
    expect(c.after).toBe("Asha and asha@example.org");
  });

  it("shows a site going away as one thing, and three with the same fate as a list", () => {
    expect(one([CHANGES.route, CHANGES.dns, CHANGES.login])).toMatchObject({ tone: "gone", title: "old-shop.example.net goes offline", before: "Served by shop" });
    const many = ["a", "b", "c"].map((x) => ({ ...CHANGES.route, key: CHANGES.route.key.replace("old-shop", x) }));
    expect(cards(many.slice(0, 2)).map((c) => c.title)).toEqual(["a.example.net goes offline", "b.example.net goes offline"]);
    expect(marks(one(many).picture)).toEqual(["a.example.net: offline", "b.example.net: offline", "c.example.net: offline"]);
  });

  it("says who a new site is for, and which of its paths need no login", () => {
    const route = op({ kind: "tunnel-ingress", key: "t new.example.net", after: { rules: [{ hostname: "new.example.net", service: "http://10.0.0.13:8080" }] } });
    const login = op({ kind: "access-app", key: "new.example.net", after: people("asha") });
    const c = one([route, login, op({ kind: "access-app", key: "new.example.net/healthcheck/", after: app(bypass) })]);
    expect(c).toMatchObject({ title: "new.example.net goes live on worker, port 8080, behind a login", note: "Open to everyone without a login: /healthcheck/." });
    expect(marks(c.picture)).toEqual(["+Asha"]);
    expect(one([route, op({ kind: "access-app", key: "new.example.net", after: app(bypass) })]).title).toMatch(/open to everyone$/);
  });

  it("reads where a site leads past the rule for one path, a server with no address yet, and a fixed answer", () => {
    const live = (...services: string[]) => one([op({ kind: "tunnel-ingress", key: "t new.example.net", droplet: "worker-3.example.com", after: { rules: services.map((service, i) => ({ service, ...(i < services.length - 1 ? { path: "^/admin" } : {}) })) } })]).title;
    expect(live("http_status:404", "http://10.0.0.13:80")).toBe("new.example.net goes live on worker");
    expect(live(`http://${KNOWN_AFTER_CREATE}:80`)).toBe("new.example.net goes live on worker-3");
    expect(live("http_status:404")).toBe("new.example.net goes live with a fixed 404 answer");
  });

  it("makes one card of a server that leaves, with every name that led to it", () => {
    const its = (x: string) => [
      op({ kind: "infra-target", key: `${x}.mail.example.com`, action: "delete", before: {}, after: null }),
      op({ kind: "dns-record", key: `CNAME ssh-${x}-mail.example.com`, action: "delete", before: {}, after: null }),
      op({ kind: "tunnel-ingress", key: `t ssh-${x}-mail.example.com`, action: "delete", before: {}, after: null }),
      op({ kind: "dns-record", key: `A vpc-${x}-mail.example.com`, action: "delete", before: {}, after: null }),
    ];
    const config = { ...CHANGES.sshConfig, after: { hosts: 11, added: [], removed: ["old.mail.example.com"] } };
    expect(one([...its("old"), config])).toMatchObject({ tone: "gone", title: "The SSH route to old.mail is removed", ops: { length: 5 } });
    expect(one(["a", "b", "c"].flatMap(its))).toMatchObject({ title: "The SSH route to a.mail, b.mail and c.mail is removed", ops: { length: 12 } });
  });

  it("makes one card of the same change on three or more servers or paths, and names them", () => {
    const open = (path: string) => op({ kind: "access-app", key: path, after: app(bypass) });
    expect(one(["/a", "/b", "/c"].map((x) => open(`shop.example.com${x}`)))).toMatchObject({ title: "Anyone can open 3 paths on shop.example.com, with no login", facts: [["Addresses", "shop.example.com/a, shop.example.com/b and shop.example.com/c"]] });
    expect(one(["a", "b", "c"].map((x) => open(`${x}.example.com/ping`))).title).toBe("Anyone can open /ping on 3 sites, with no login");
    const wall = (x: string) => ({ ...CHANGES.firewall, key: `infra-${x}`, droplet: `${x}.example.com` });
    expect(one(["shop", "db", "cache"].map(wall))).toMatchObject({ title: "worker-3 can reach shop, db and cache on port 5432, and tools no longer can" });
    const agent = (x: string) => op({ kind: "access-app", key: `ssh-${x}.example.com`, droplet: `${x}.example.com`, action: "update", reason: "SSH: add infra-monitoring (needed by monitoring)", before: people("asha"), after: app({ id: "p" }, { decision: "allow", include: [{ email: { email: "asha@example.com" } }] }) });
    expect(one(["shop", "db", "cache"].map(agent)).title).toBe("infra-monitoring token can SSH to shop, db and cache");
  });

  it("knows the staff policy by name, though the plan has only its id", () => {
    const c = buildCards([op({ kind: "access-app", key: "wiki.example.com", after: app({ id: "Staff-Policy" }) })], [], { ...NAMES, staffPolicy: "staff-policy" })[0]!.card;
    expect(c.after).toBe("Staff");
  });

  it("shows a site that moves with both ends", () => {
    const at = (tunnel: string, ip: string, action: "create" | "delete") => { const v = { rules: [{ hostname: "shop.example.net", service: `http://${ip}:80` }] }; return op({ kind: "tunnel-ingress", key: `${tunnel} shop.example.net`, action, before: action === "delete" ? v : null, after: action === "delete" ? null : v }); };
    expect(one([at("t1", "10.0.0.11", "delete"), at("t2", "10.0.0.13", "create")]).title).toBe("shop.example.net moves from shop to worker");
  });

  it("leads with what opens up, and never calls an address range or a token everyone", () => {
    const path = "shop.example.com/hook";
    const rule = (before: PlanOp["before"], after: PlanOp["after"]) => one([op({ kind: "access-app", key: path, action: before ? "update" : "create", before, after })]);
    expect(rule(null, app(bypass))).toMatchObject({ tag: "Opens up", title: `Anyone can open ${path}, with no login` });
    expect(rule(people("asha"), app(bypass)).picture).toMatchObject({ left: [{ name: "Asha" }, { name: "Everyone", state: "risk" }] });
    expect(rule(app(bypass), people("asha")).title).toBe(`${path} needs a login after this`);
    const range = rule(null, app({ decision: "bypass", include: [{ ip: { ip: "198.51.100.0/24" } }] }, { decision: "non_identity", include: [{ service_token: { token_id: TOKEN } }] }));
    expect(range).toMatchObject({ tag: "Access", after: "198.51.100.0/24 and deploy token", picture: { right: { sub: "some skip the login" } } });
    // A reusable policy is only a link: what it allows isn't in the plan.
    expect(rule(null, app({ reusable_policy: "x" })).after).toBe("a shared access rule");
    expect(cards([CHANGES.target, CHANGES.route, CHANGES.open]).map((c) => c.tag)).toEqual(["Goes away", "Opens up", "Access"]);
  });

  it("names servers on a port, by address and by id, and marks a port opened to the internet", () => {
    const fw = (before: object[], after: object[]) => one([{ ...CHANGES.firewall, before: firewall(before), after: firewall(after) }]);
    const c = one([CHANGES.firewall]);
    expect(c.title).toBe("worker-3 can reach db on port 5432, and tools no longer can");
    expect(marks(c.picture)).toEqual(["-tools", "+worker-3"]);
    expect(fw([], [{ protocol: "tcp", ports: "22", sources: { droplet_ids: [15, 99] } }]).after).toBe("cache and server 99");
    expect(fw([tcp("80", 11)], [{ protocol: "tcp", ports: "80", sources: { addresses: ["0.0.0.0/0", "::/0"] } }])).toMatchObject({ tag: "Opens up", title: "Anyone on the internet can reach db on port 80" });
    expect(marks(fw([tcp("80", 11), tcp("81", 11)], [tcp("80", 13)]).picture)).toEqual(["Port 80: shop -> worker", "Port 81: shop -> closed"]);
    expect(one([{ ...CHANGES.firewall, action: "create", before: null }]).title).toBe("db gets its own firewall");
  });

  it("puts three or more private names on one card", () => {
    const name = (n: string, ip: string) => op({ key: `A vpc-${n}.example.com`, kind: "dns-record", droplet: `${n}.example.com`, after: { content: ip } });
    const c = one([name("cache", "10.0.0.2"), name("shop", "10.0.0.3"), name("tools", "10.0.0.4")]);
    expect(c.title).toBe("The private names of cache, shop and tools are created");
    expect(c.after).toBe("Their private addresses");
  });

  it("reads who may use WARP, staff included", () => {
    const warp = (identity: string) => one([op({ kind: "gateway-rule", key: "infra-sync: warp cache.example.com 9100/udp", droplet: "cache.example.com", after: { identity } })]).title;
    expect(warp('identity.email in {"asha@example.com" "ben@example.com"}')).toBe("Asha and Ben can reach cache on port 9100 (UDP) over WARP");
    expect(warp('identity.email matches "^[^@]+@example[.]com$"')).toBe("Everyone at example.com can reach cache on port 9100 (UDP) over WARP");
  });

  it("gathers a new server's names, SSH and shared config, but not its sites", () => {
    const site = op({ kind: "tunnel-ingress", key: "t new.example.net", droplet: "worker-3.example.com", after: { rules: [{ service: "http://10.0.0.13:80" }] } });
    const [site_, server] = [cards([CHANGES.droplet, CHANGES.vpc, CHANGES.newTarget, CHANGES.sshConfig, site])].flatMap((xs) => [xs.find((c) => c.title.includes("new.example.net")), xs.find((c) => c.title.includes("new server"))]);
    expect(site_!.ops).toHaveLength(1);
    expect(server).toMatchObject({ title: "A new server, worker-3, is created", facts: [["Size", "2 CPUs, 4 GB"], ["Region", "Bangalore (blr1)"], ["System", "Ubuntu 24.04"], ["IP address", "Known once it exists"]] });
    expect(server!.ops).toHaveLength(4);
  });

  it("puts one alert setting in the title, and groups servers that change the same way", () => {
    const quiet = { settings: { "checks.http_4xx_spike.enabled": { before: true, after: false }, "checks.http_4xx_spike.severity": { before: "minor" as const, after: undefined } } };
    expect(one([CHANGES.checks], [delta(quiet)])).toMatchObject({ after: "Alert on 4xx spikes: Off", ops: [{ name: "shop.example.com" }] });
    expect(one([], [delta({ settings: { "checks.http_4xx_spike.enabled": { before: true, after: false } } })])).toMatchObject({ title: "shop stops alerting on 4xx spikes", preview: true });
    const c = one([], ["shop", "db", "worker"].map((x) => delta({ node: `${x}.example.com`, service: `${x}.example.com`, oldService: `${x}.example.com`, oldPin: "1.2.0", newPin: "1.3.0" })));
    expect(c).toMatchObject({ title: "shop, db and worker get monitoring agent 1.3.0" });
    expect(one([], [delta({ oldMode: "shadow", newMode: "live" })]).title).toBe("Problems on shop start telling people");
    expect(one([], [delta({ kind: "added", installer: "add" })]).note).toMatch(/infra-monitoring token is added/);
  });

  it("makes no card of a held, exempt or unreadable monitoring row", () => {
    expect(cards([], [delta({ frozen: true }), delta({ kind: "exempt" }), delta({ kind: "unknown" })])).toEqual([]);
  });

  it("says who is paged first, once for all severities", () => {
    const c = one([CHANGES.onCall, { ...CHANGES.onCall, key: "c0c1c2c3c4c5" }, { ...CHANGES.onCall, key: "c0c1c2c3c4c5:minor" }]);
    expect(c).toMatchObject({ title: "Dana is paged first for db, instead of Ben", before: "Ben, then Asha", after: "Dana, then Asha", say: "This is for every incident." });
    expect(marks(c.picture)).toEqual(["Straight away: Ben -> Dana", "After 30 minutes: Asha -> Asha"]);
  });

  it("folds a crowd, and still counts it", () => {
    const names = Array.from({ length: 30 }, (_, i) => `p${i}@example.com`);
    const c = one([{ ...CHANGES.target, sshAccess: { before: { emails: names.slice(0, 20), usernames: ["ubuntu"] }, after: { emails: names, usernames: ["ubuntu"] } } }]);
    expect(c.title).toBe("10 people get SSH to db");
    expect(marks(c.picture)).toEqual(["+P20", "+P21", "+P22", "+7 more"]);
    expect(c.after).toBe("P0, P1, P2, P3 and 26 more");
  });
});
