// Decision 38: people reach allow.tunnel ports over WARP (Gateway network rules the tool owns), the
// SSH route apps get the WARP session, and hand-made apps with it off are reported.

import { describe, expect, it } from "vitest";
import { planCloudflare } from "../../src/cloudflare/index.js";
import type { GatewayRule } from "../../src/cloudflare/types.js";
import { dstRanges, warpIdentity, warpSessionReport, warpTraffic } from "../../src/cloudflare/warp.js";
import { KNOWN_AFTER_CREATE } from "../../src/core/constants.js";
import type { PlanOp } from "../../src/core/plan.js";
import { parsePort } from "../../src/core/values.js";
import { changes, defaultDeny, desiredFor, droplet, FakeCloudflare, opKeys, planOnly, run, T_NYC1, testAccount } from "./fake.js";

const DB = "db.example.com";
const RULE = "infra-sync: warp db.example.com 8443/tcp";
const STAFF_ID = 'identity.email matches "^[^@]+@example[.]com$"';
const TRAFFIC = 'net.dst.ip in {10.0.0.20} and net.dst.port == 8443 and net.protocol == "tcp"';

const account = () => ({ ...testAccount(), groups: { admins: ["admin@example.com", "ops@example.com"], "db-team": ["dev@example.com", "ana@example.com"] } });

function world(who: string[] = ["staff"], port = "8443/tcp"): FakeCloudflare {
  const f = new FakeCloudflare();
  f.droplets = [droplet(10, DB, "nyc1", "10.0.0.20", ["env-prod"])];
  f.routes[DB] = [{ port, who }];
  f.gateway = [
    { id: "gw-hand-1", name: "Allow infrastructure targets", action: "allow", enabled: true, filters: ["l4"], traffic: "net.dst.ip in {10.0.0.0/16} and net.dst.port == 22", identity: "", precedence: 1000 },
    defaultDeny(5000),
  ];
  return f;
}
const warpRules = (f: FakeCloudflare) => f.gateway.filter((g) => g.name?.startsWith("infra-sync: warp "));
const gwOps = (ops: PlanOp[]) => ops.filter((o) => o.kind === "gateway-rule");

describe("Gateway WARP rules (decision 38)", () => {
  it("creates one allow rule per entry with people: staff as a regex on the account's email domain, just above the default deny", async () => {
    const f = world();
    const r = await run(f, { account: account() });
    expect(r.errors).toEqual([]);
    expect(r.result.failed).toEqual([]);
    expect(warpRules(f)).toEqual([
      expect.objectContaining({ name: RULE, action: "allow", enabled: true, filters: ["l4"], traffic: TRAFFIC, identity: STAFF_ID, device_posture: "", precedence: 4999 }),
    ]);
    // No route, no Access app, no DNS for a people-only entry.
    expect(f.apps.some((a) => a.name?.startsWith("infra-sync: tunnel "))).toBe(false);
    expect(f.tunnels[T_NYC1]!.config!.ingress!.some((x) => x.service.startsWith("tcp://"))).toBe(false);
    // The hand-made rules are never written.
    expect(f.writes().filter((c) => c.path.includes("/gateway/rules/gw-"))).toEqual([]);
    expect(changes(await planOnly(f, account()))).toEqual([]);
  });

  it("lists the people of groups and emails; staff wins when mixed with groups", async () => {
    const f = world(["db-team", "ops@example.com"]);
    await run(f, { account: account() });
    expect(warpRules(f)[0]!.identity).toBe('identity.email in {"ana@example.com" "dev@example.com" "ops@example.com"}');
    f.routes[DB] = [{ port: "8443/tcp", who: ["db-team", "staff"] }];
    const r = await run(f, { account: account() });
    expect(opKeys(r.plan).filter((k) => k.includes("gateway"))).toEqual([`update gateway-rule ${RULE}`]);
    expect(warpRules(f)).toEqual([expect.objectContaining({ identity: STAFF_ID, precedence: 4999 })]);
  });

  it("updates the rule in place when the people change, deletes it when the entry goes; a no-op otherwise", async () => {
    const f = world(["db-team"]);
    await run(f, { account: account() });
    const id = warpRules(f)[0]!.id;
    f.routes[DB] = [{ port: "8443/tcp", who: ["admins"] }];
    let r = await run(f, { account: account() });
    expect(opKeys(r.plan).filter((k) => k.includes("gateway"))).toEqual([`update gateway-rule ${RULE}`]);
    expect(warpRules(f)).toEqual([expect.objectContaining({ id, identity: 'identity.email in {"admin@example.com" "ops@example.com"}', precedence: 4999 })]);
    expect(gwOps((await planOnly(f, account())).ops)).toEqual([]);
    f.routes[DB] = [];
    r = await run(f, { account: account() });
    expect(opKeys(r.plan).filter((k) => k.includes("gateway"))).toEqual([`delete gateway-rule ${RULE}`]);
    expect(warpRules(f)).toEqual([]);
    expect(f.gateway).toHaveLength(2);
  });

  it("treats a rule stored with or without /32 on the address as the same (no update every plan)", async () => {
    const f = world();
    await run(f, { account: account() });
    const rule = warpRules(f)[0]!;
    expect(rule.traffic).toBe(TRAFFIC);
    rule.traffic = TRAFFIC.replace("{10.0.0.20}", "{10.0.0.20/32}");
    expect(gwOps((await planOnly(f, account())).ops)).toEqual([]);
  });
  it("puts back a rule edited by hand (identity, enabled, posture), keeping its precedence", async () => {
    const f = world();
    await run(f, { account: account() });
    Object.assign(warpRules(f)[0]!, { identity: "", enabled: false, device_posture: "any(device_posture.checks.passed[*] in {\"x\"})" });
    await run(f, { account: account() });
    expect(warpRules(f)).toEqual([expect.objectContaining({ identity: STAFF_ID, enabled: true, device_posture: "", precedence: 4999 })]);
  });

  it("places new rules on the highest free precedences below the block rule and never on a taken one", async () => {
    const f = world();
    f.routes[DB] = [
      { port: "8443/tcp", who: ["staff"] },
      { port: "9100/udp", who: ["admins"] },
    ];
    f.gateway.push({ id: "gw-hand-2", name: "Something by hand", action: "allow", enabled: true, filters: ["l4"], traffic: "net.dst.ip in {10.0.0.9/32}", precedence: 4999 });
    const r = await run(f, { account: account() });
    expect(r.result.failed).toEqual([]);
    const byName = Object.fromEntries(warpRules(f).map((g) => [g.name, g.precedence]));
    expect(byName).toEqual({ [RULE]: 4998, "infra-sync: warp db.example.com 9100/udp": 4997 });
    expect(warpRules(f).find((g) => g.name?.endsWith("9100/udp"))!.traffic).toBe('net.dst.ip in {10.0.0.20} and net.dst.port == 9100 and net.protocol == "udp"');
  });

  it("keeps an owned rule's precedence when it is below the block rule; moves one that is not", async () => {
    const f = world();
    const mine = (precedence: number): GatewayRule => ({ id: "gw-mine", name: RULE, action: "allow", enabled: true, filters: ["l4"], traffic: TRAFFIC, identity: STAFF_ID, device_posture: "", precedence });
    f.gateway.push(mine(3000));
    expect(gwOps((await planOnly(f, account())).ops)).toEqual([]);
    f.gateway = [...f.gateway.filter((g) => g.id !== "gw-mine"), mine(6000)];
    const r = await run(f, { account: account() });
    expect(gwOps(r.plan.ops)).toEqual([expect.objectContaining({ action: "update", key: RULE, before: expect.objectContaining({ precedence: 6000 }) })]);
    expect(warpRules(f)).toEqual([expect.objectContaining({ id: "gw-mine", precedence: 4999 })]);
    // On a value another rule has, it moves too.
    f.gateway = [...f.gateway.filter((g) => g.id !== "gw-mine"), mine(1000)];
    await run(f, { account: account() });
    expect(warpRules(f)[0]!.precedence).toBe(4999);
  });

  it("finds the default deny by what it does (block, network, no identity, ranges covering the droplet), in either field form", async () => {
    const f = world();
    f.gateway = [
      { ...defaultDeny(7000, "ip.dst in {10.0.0.0/8}"), name: "a name the tool never relies on" },
      // Not candidates: an identity, a disabled rule, an http rule, a range that doesn't cover the droplet.
      defaultDeny(100, "net.dst.ip in {10.0.0.0/8}", { id: "gw-x1", identity: 'identity.email == "x@example.com"' }),
      defaultDeny(200, "net.dst.ip in {10.0.0.0/8}", { id: "gw-x2", enabled: false }),
      defaultDeny(300, "net.dst.ip in {10.0.0.0/8}", { id: "gw-x3", filters: ["http"] }),
      defaultDeny(400, "net.dst.ip in {10.9.0.0/16}", { id: "gw-x4" }),
    ];
    const r = await run(f, { account: account() });
    expect(r.errors).toEqual([]);
    expect(warpRules(f)[0]!.precedence).toBe(6999);
  });

  it("fails with a clear error and plans no Gateway change when the block rule is missing", async () => {
    const f = world();
    f.gateway = [defaultDeny(400, "net.dst.ip in {10.9.0.0/16}")];
    const r = await run(f, { account: account() });
    expect(r.plan.diagnostics.filter((d) => d.level === "error").map((d) => d.code)).toEqual(["cloudflare-gateway-block-rule"]);
    expect(r.errors[0]).toContain("no hand-made Gateway network rule blocks the droplets' private addresses (10.0.0.20)");
    expect(r.errors[0]).toContain("block rules seen that don't cover them");
    expect(gwOps(r.plan.ops)).toEqual([]);
    expect(warpRules(f)).toEqual([]);
  });

  it("fails when the block rule is ambiguous, and leaves even its own stale rules alone", async () => {
    const f = world();
    f.gateway = [defaultDeny(5000), defaultDeny(6000, "net.dst.ip in {10.0.0.0/8}"), { id: "gw-old", name: "infra-sync: warp db.example.com 1/tcp", action: "allow", precedence: 10 }];
    const r = await run(f, { account: account() });
    expect(r.errors).toEqual([expect.stringContaining("2 hand-made Gateway network rules could be the default deny")]);
    expect(gwOps(r.plan.ops)).toEqual([]);
    expect(f.gateway.some((g) => g.id === "gw-old")).toBe(true);
  });

  it("needs no block rule when no entry has people: owned rules no entry wants are still deleted", async () => {
    const f = world(["service-token:etl"]);
    f.routes[DB] = [{ route: "db-etl.example.com", port: "8443/tcp", who: ["service-token:etl"] }];
    f.gateway = [{ id: "gw-old", name: "infra-sync: warp gone.example.com 22/tcp", action: "allow", precedence: 10 }];
    const r = await run(f, { account: account() });
    expect(r.errors).toEqual([]);
    expect(gwOps(r.plan.ops).map((o) => o.action)).toEqual(["delete"]);
    expect(f.gateway).toEqual([]);
  });

  it("only ever touches rules named with its prefix", async () => {
    const f = world();
    f.gateway.push({ id: "gw-hand-3", name: "infra-sync: something by hand", action: "allow", enabled: true, filters: ["l4"], traffic: "net.dst.ip in {10.0.0.30/32}", precedence: 2000 });
    const r = await run(f, { account: account() });
    expect(gwOps(r.plan.ops).map((o) => o.key)).toEqual([RULE]);
    expect(f.gateway.find((g) => g.id === "gw-hand-3")).toMatchObject({ name: "infra-sync: something by hand" });
  });

  it("a failed read is an error, plans no Gateway change, and the rest of the plan is still shown", async () => {
    const f = world();
    f.routes[DB] = [{ route: "db-etl.example.com", port: "8443/tcp", who: ["service-token:etl", "staff"] }];
    f.failWhen((c) => (c.method === "GET" && c.path.endsWith("/gateway/rules") ? { status: 403 } : undefined));
    const r = await run(f, { account: account(), apply: false });
    expect(r.plan.diagnostics.filter((d) => d.level === "error").map((d) => d.code)).toEqual(["cloudflare-gateway-read-error"]);
    expect(r.errors[0]).toContain('"Zero Trust: Edit"');
    expect(gwOps(r.plan.ops)).toEqual([]);
    expect(r.plan.ops.some((o) => o.kind === "access-app" && o.key === "db-etl.example.com")).toBe(true);
  });

  it("never builds a rule without an identity: an entry whose group is unknown keeps the rule it has", async () => {
    const f = world(["nobody"]);
    f.gateway.push({ id: "gw-mine", name: RULE, action: "allow", enabled: true, filters: ["l4"], traffic: TRAFFIC, identity: 'identity.email in {"a@example.com"}', precedence: 3000 });
    const r = await run(f, { account: account() });
    expect(gwOps(r.plan.ops)).toEqual([]);
    expect(r.warnings).toEqual(expect.arrayContaining([expect.stringContaining(`${RULE}: the who-list names no one`)]));
  });

  it("a frozen droplet's rule is a report op; a droplet being created gets a pending rule", async () => {
    const f = world();
    f.frozen.add(DB);
    let r = await run(f, { account: account() });
    expect(gwOps(r.plan.ops)).toEqual([expect.objectContaining({ action: "report", key: RULE })]);
    expect(warpRules(f)).toEqual([]);
    const g = world();
    g.droplets = [];
    g.toCreate[DB] = { env: "prod" };
    r = await run(g, { account: account() });
    expect(gwOps(r.plan.ops)).toEqual([expect.objectContaining({ action: "create", pending: true, key: RULE, after: expect.objectContaining({ traffic: expect.stringContaining(KNOWN_AFTER_CREATE) }) })]);
    expect(warpRules(g)).toEqual([]);
  });

  it("reads every page of the Gateway rules (result_info has total_count, no total_pages)", async () => {
    const f = world();
    for (let i = 0; i < 250; i++) f.gateway.push({ id: `gw-many-${i}`, name: `hand ${i}`, action: "allow", filters: ["dns"], precedence: 10000 + i });
    const r = await run(f, { account: account() });
    expect(r.errors).toEqual([]);
    expect(f.calls.filter((c) => c.method === "GET" && c.path.endsWith("/gateway/rules"))).toHaveLength(3);
    expect(warpRules(f)).toHaveLength(1);
  });

  it("expression helpers: traffic, staff and people identities, destination ranges", () => {
    expect(warpTraffic("10.0.0.5", parsePort("8443/tcp"))).toBe('net.dst.ip in {10.0.0.5} and net.dst.port == 8443 and net.protocol == "tcp"');
    expect(warpIdentity({ staffDomain: "example.co.uk", emails: ["a@example.co.uk"] })).toBe('identity.email matches "^[^@]+@example[.]co[.]uk$"');
    expect(warpIdentity({ emails: ["b@example.com", "a@example.com"] })).toBe('identity.email in {"a@example.com" "b@example.com"}');
    expect(dstRanges("ip.dst in {10.0.0.0/8 10.1.0.0/16} and net.dst.port == 22")).toHaveLength(2);
    expect(dstRanges("net.dst.ip == 10.0.0.1")).toEqual([[167772161, 167772161]]);
    expect(dstRanges("net.dst.ip in {fd00::/8}")).toBeUndefined();
    expect(dstRanges("net.dst.port == 22")).toBeUndefined();
  });
});

describe("WARP session on Access apps (decision 38)", () => {
  it("turns it on for the SSH route apps, and plans the update for an existing app without it", async () => {
    const f = new FakeCloudflare();
    f.droplets = [droplet(10, DB, "nyc1", "10.0.0.20", ["env-prod"])];
    await run(f);
    const app = f.apps.find((a) => a.domain === "ssh-db.example.com")!;
    expect(app.allow_authenticate_via_warp).toBe(true);
    expect(changes(await planOnly(f))).toEqual([]);
    delete app.allow_authenticate_via_warp;
    const r = await run(f);
    expect(opKeys(r.plan).filter((k) => !k.startsWith("report"))).toEqual(["update access-app ssh-db.example.com"]);
    expect(f.apps.find((a) => a.domain === "ssh-db.example.com")!.allow_authenticate_via_warp).toBe(true);
  });

  it("reports hand-made self-hosted apps that let people in with the WARP session off or unset, one note each, and changes nothing", async () => {
    const people = [{ name: "people", decision: "allow" as const, include: [{ email: { email: "a@example.com" } }] }];
    const apps = [
      { id: "h1", name: "Hand tool", type: "self_hosted", domain: "tool.example.com", allow_authenticate_via_warp: false, policies: people },
      { id: "h2", name: "Hand unset", type: "self_hosted", domain: "unset.example.com", policies: people },
      { id: "h3", name: "Hand on", type: "self_hosted", domain: "on.example.com", allow_authenticate_via_warp: true, policies: people },
      { id: "h4", name: "Hand bypass", type: "self_hosted", domain: "open.example.com", policies: [{ name: "open", decision: "bypass" as const, include: [{ everyone: {} }] }] },
      { id: "h5", name: "infra-sync: web site.example.com", type: "self_hosted", domain: "site.example.com", policies: people },
      { id: "h6", name: "Hand saas", type: "saas", policies: people },
    ];
    const notes = warpSessionReport(apps);
    expect(notes.map((d) => [d.level, d.code])).toEqual([
      ["info", "cloudflare-warp-session-off"],
      ["info", "cloudflare-warp-session-off"],
    ]);
    expect(notes[0]!.message).toContain('"Hand tool" (tool.example.com)');
    expect(notes[1]!.message).toContain("not set");

    const f = new FakeCloudflare();
    f.apps.push(apps[0]!);
    const plan = planCloudflare(desiredFor(f), { zones: f.zones, targets: [], apps: f.apps, tunnels: {}, dns: {}, waf: {}, gateway: [] });
    expect(plan.diagnostics.filter((d) => d.code === "cloudflare-warp-session-off")).toHaveLength(1);
    expect(plan.ops.some((o) => o.key === "tool.example.com")).toBe(false);
  });
});
