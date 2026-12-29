import { describe, expect, it } from "vitest";
import { KNOWN_AFTER_CREATE } from "../../src/core/constants.js";
import { createRequest } from "../../src/droplets/index.js";
import { buildDesired } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { createFirewallProvider, type DoFirewall, planFirewall } from "../../src/firewall/index.js";
import { exampleFiles, observedDroplet } from "../helpers.js";

const site = "shop.example.com";
const connector = "connector.example.com";
const caller = "worker.example.com";
const peer = "connector-2.example.com";
const firewallId = "e140cbda-8dc5-4a74-9b3f-d845abae25a9";
const world = ["0.0.0.0/0", "::/0"];
const body = {
  name: "infra-shop.example.com",
  droplet_ids: [12],
  tags: [],
  inbound_rules: [
    { protocol: "icmp", ports: "0", sources: { addresses: world } },
    { protocol: "tcp", ports: "22", sources: { droplet_ids: [15] } },
    { protocol: "tcp", ports: "8080", sources: { addresses: ["10.0.0.14/32"], droplet_ids: [15] } },
  ],
  outbound_rules: [
    { protocol: "icmp", ports: "0", destinations: { addresses: world } },
    { protocol: "tcp", ports: "0", destinations: { addresses: world } },
    { protocol: "udp", ports: "0", destinations: { addresses: world } },
  ],
} satisfies Omit<DoFirewall, "id" | "status">;

async function state(opts: { siteId?: number; create?: boolean; duplicate?: boolean; siteTags?: string[]; connectorRegion?: string; callerRegion?: string; callerMissing?: boolean; connectorTunnel?: string; peer?: boolean } = {}) {
  const loaded = loadInfraFiles(await exampleFiles());
  if (!loaded.config) throw new Error("fixtures did not load");
  const cfg = loaded.config;
  cfg.droplets = cfg.droplets.filter((d) => d.file.name === site || d.file.name === caller);
  const siteSpec = cfg.droplets.find((d) => d.file.name === site)!.file;
  const callerSpec = cfg.droplets.find((d) => d.file.name === caller)!.file;
  delete callerSpec.tunnel;
  if (opts.create) {
    siteSpec.profile = "ubuntu-4";
    siteSpec.env = "prod";
  }
  siteSpec.web!.origin = "http://{ip}:8080";
  cfg.droplets.push({
    source: "droplets/connector.example.com.yaml",
    file: {
      ...callerSpec, name: connector, allow: { droplet: [], ip: [], tunnel: [] }, swarm: undefined, tunnel: opts.connectorTunnel ?? "nyc1",
    },
  });
  if (opts.peer) cfg.droplets.push({
    source: "droplets/connector-2.example.com.yaml",
    file: { ...callerSpec, name: peer, allow: { droplet: [], ip: [], tunnel: [] }, swarm: undefined, tunnel: "nyc1" },
  });
  return buildDesired(cfg, [
    ...(opts.create ? [] : [observedDroplet(site, { id: opts.siteId ?? 12, privateIpv4: "10.0.0.12", tags: opts.siteTags ?? [] })]),
    ...(opts.duplicate ? [observedDroplet(site, { id: 91 })] : []),
    observedDroplet(connector, { id: 15, region: opts.connectorRegion ?? "nyc1", privateIpv4: "10.0.0.15" }),
    ...(opts.peer ? [observedDroplet(peer, { id: 16, region: "nyc1", privateIpv4: "10.0.0.16" })] : []),
    ...(opts.callerMissing ? [] : [observedDroplet(caller, { id: 14, region: opts.callerRegion ?? "nyc1", privateIpv4: "10.0.0.14", publicIpv4: "192.0.2.14" })]),
  ]);
}

const fw = (override: Partial<DoFirewall> = {}): DoFirewall => ({ id: firewallId, status: "succeeded", ...body, ...override });
const liveTarget = { id: 12, name: site, tags: [] as string[], region: { slug: "nyc1" } };
const reads = (firewalls: DoFirewall[], target = liveTarget, readFirewall = () => fw()) => {
  const writes: Array<{ method?: string; path: string; body: unknown }> = [];
  const fetch: RunContext["fetch"] = async (url, req) => {
    const { pathname } = new URL(url);
    if (req?.method !== "GET") {
      writes.push({ ...(req?.method ? { method: req.method } : {}), path: pathname, body: JSON.parse(String(req?.body)) });
      return Response.json({ firewall: { ...fw(), status: "waiting" } }, { status: 202 });
    }
    if (pathname === "/v2/droplets/12") return Response.json({ droplet: target });
    if (pathname === "/v2/firewalls") return Response.json({ firewalls, meta: { total: firewalls.length } });
    if (pathname === `/v2/firewalls/${firewallId}`) return Response.json({ firewall: readFirewall() });
    throw new Error(`unexpected GET: ${pathname}`);
  };
  return { fetch, writes };
};

function context(desired: Awaited<ReturnType<typeof state>>, fetch: RunContext["fetch"], mode: RunContext["mode"] = "apply"): RunContext {
  return { account: desired.account, fetch, mode, allowWrites: mode === "apply", secrets: new Secrets({ DO_TOKEN: "fake" }), now: () => new Date(0), sleep: async () => {} };
}

// Every droplet is enforced, the caller and the connectors too: these look at one of them, the site by default.
const changes = (plan: ReturnType<typeof planFirewall>, droplet = site) => plan.ops.filter((o) => o.droplet === droplet);
const errors = (plan: ReturnType<typeof planFirewall>, droplet = site) => plan.diagnostics.filter((d) => d.level === "error" && d.droplet === droplet);

describe("managed firewall planning", () => {
  it("enforces every declared droplet, whatever its file says, and only ever plans managed firewalls", async () => {
    const plan = planFirewall(await state(), { firewalls: [] });
    expect(plan.diagnostics).toEqual([]);
    expect(plan.ops.map((o) => [o.kind, o.action, o.key]).sort()).toEqual([
      ["firewall", "create", `infra-${connector}`],
      ["firewall", "create", `infra-${site}`],
      ["firewall", "create", `infra-${caller}`],
    ]);
  });

  it("creates an exclusive firewall with the declared callers, regional tunnel access and open egress", async () => {
    const plan = planFirewall(await state(), { firewalls: [] });
    expect(errors(plan)).toEqual([]);
    expect(changes(plan)).toMatchObject([{ action: "create", kind: "firewall", key: body.name, after: body }]);
    expect(plan.ops.filter((o) => o.droplet === site)).toHaveLength(1);
  });

  it("resolves an unambiguous existing name to its current ID without a pin in the file", async () => {
    const plan = planFirewall(await state({ siteId: 99 }), { firewalls: [] });
    expect(errors(plan)).toEqual([]);
    expect(changes(plan)).toMatchObject([{ action: "create", after: { droplet_ids: [99] } }]);
  });

  it("does not plan a write when more than one droplet has the canonical name", async () => {
    const plan = planFirewall(await state({ duplicate: true }), { firewalls: [] });
    expect(changes(plan)).toEqual([]);
    expect(errors(plan)).toMatchObject([{ code: "firewall-identity", droplet: site }]);
  });

  it("plans an untagged new droplet and defers the firewall until the ID exists", async () => {
    const wanted = await state({ create: true });
    expect(createRequest(wanted.droplets.find((d) => d.name === site)!)).toMatchObject({ tags: [], region: "nyc1" });
    const plan = planFirewall(wanted, { firewalls: [] });
    expect(errors(plan)).toEqual([]);
    expect(changes(plan)).toMatchObject([{ action: "create", pending: true, after: { droplet_ids: [KNOWN_AFTER_CREATE] } }]);
  });

  it("blocks provisioning if the managed name is reserved by an old firewall", async () => {
    const plan = planFirewall(await state({ create: true }), { firewalls: [fw()] });
    expect(changes(plan)).toEqual([]);
    expect(errors(plan)).toMatchObject([{ code: "firewall-conflict", droplet: site }]);
  });

  it.each([
    { firewalls: [fw({ name: "infra-other.example.com", id: "other", droplet_ids: [12] })], siteTags: [] },
    { firewalls: [fw({ droplet_ids: [99] })], siteTags: [] },
    { firewalls: [fw({ droplet_ids: [12, 99] })], siteTags: [] },
  ])("never claims a conflicting firewall attachment or name", async ({ firewalls, siteTags }) => {
    const plan = planFirewall(await state({ siteTags }), { firewalls });
    expect(changes(plan)).toEqual([]);
    expect(errors(plan)).toMatchObject([{ code: "firewall-conflict", droplet: site }]);
  });

  it.each([
    { firewalls: [fw({ name: "legacy-direct", id: "other", droplet_ids: [12] })], siteTags: [] },
    { firewalls: [fw({ name: "legacy-tagged", id: "other", tags: ["legacy"], droplet_ids: [] })], siteTags: ["legacy"] },
  ])("warns and plans only the new firewall when a legacy firewall already covers the droplet", async ({ firewalls, siteTags }) => {
    const plan = planFirewall(await state({ siteTags }), { firewalls });
    expect(errors(plan)).toEqual([]);
    expect(changes(plan)).toMatchObject([{ action: "create", key: body.name, after: body }]);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "warning", code: "firewall-overlap", droplet: site }));
  });

  it("warns about lingering legacy coverage even after the managed firewall matches", async () => {
    const plan = planFirewall(await state(), { firewalls: [fw(), fw({ name: "old-firewall", id: "other" })] });
    expect(changes(plan)).toEqual([]);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "warning", code: "firewall-overlap" }));
  });

  it("blocks instead of trusting a connector found in the wrong region", async () => {
    const plan = planFirewall(await state({ connectorRegion: "blr1" }), { firewalls: [] });
    expect(changes(plan)).toEqual([]);
    expect(errors(plan)).toMatchObject([{ code: "firewall-connectors", droplet: site }]);
  });

  it("enforces a connector too: SSH from its region's connectors (itself and peers), nothing else inbound", async () => {
    const plan = planFirewall(await state({ peer: true }), { firewalls: [] });
    expect(errors(plan, connector)).toEqual([]);
    const op = changes(plan, connector)[0]!;
    expect(op).toMatchObject({ action: "create", key: "infra-connector.example.com" });
    const after = op.after as typeof body;
    expect(after.droplet_ids).toEqual([15]);
    expect(after.inbound_rules).toEqual([
      { protocol: "icmp", ports: "0", sources: { addresses: world } },
      { protocol: "tcp", ports: "22", sources: { droplet_ids: [15, 16] } },
    ]);
    expect(after.outbound_rules).toEqual(body.outbound_rules);
  });

  it("blocks a connector declared for a region it is not in", async () => {
    const plan = planFirewall(await state({ connectorTunnel: "blr1" }), { firewalls: [] });
    expect(changes(plan, connector)).toEqual([]);
    expect(errors(plan, connector)).toContainEqual(expect.objectContaining({ code: "firewall-connectors", droplet: connector }));
  });

  it("blocks instead of silently omitting an unavailable required caller", async () => {
    const plan = planFirewall(await state({ callerMissing: true }), { firewalls: [] });
    expect(changes(plan)).toEqual([]);
    expect(errors(plan)).toMatchObject([{ code: "firewall-source", droplet: site }]);
  });

  it("uses an out-of-region caller's public address with a warning", async () => {
    const plan = planFirewall(await state({ callerRegion: "blr1" }), { firewalls: [] });
    const payload = changes(plan)[0]!.after as typeof body;
    expect(payload.inbound_rules.find((r) => r.ports === "8080")?.sources).toEqual({ addresses: ["192.0.2.14/32"], droplet_ids: [15] });
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "warning", code: "firewall-cross-region" }));
  });

  it("updates the tool-owned firewall in place when its rules drift", async () => {
    const plan = planFirewall(await state(), { firewalls: [fw({ inbound_rules: [] })] });
    expect(errors(plan)).toEqual([]);
    expect(changes(plan)).toMatchObject([{ action: "update", ids: { firewall: firewallId }, after: body }]);
  });

  it("leaves an already matching firewall alone despite API rule ordering and equivalent all-port spelling", async () => {
    const reversed = fw({
      inbound_rules: [...body.inbound_rules].reverse(),
      outbound_rules: body.outbound_rules.map((r) => ({ ...r, ports: r.protocol === "icmp" ? "0" : "all" })),
    });
    const plan = planFirewall(await state(), { firewalls: [reversed] });
    expect(errors(plan)).toEqual([]);
    expect(changes(plan)).toEqual([]);
  });
});

describe("managed firewall apply", () => {
  it("refuses to plan on an incomplete firewall listing", async () => {
    const desired = await state();
    const fetch: RunContext["fetch"] = async () => Response.json({ firewalls: [], meta: { total: 1 } });
    const provider = createFirewallProvider(context(desired, fetch));
    await expect(provider.observe(desired)).rejects.toThrow("incomplete firewall listing");
  });

  it("attaches the firewall with one POST to the resolved ID", async () => {
    const desired = await state();
    const observed = { firewalls: [] };
    const { fetch, writes } = reads([]);
    const provider = createFirewallProvider(context(desired, fetch));
    const result = await provider.apply(changes(provider.diff(desired, observed)), observed);
    expect(result.failed).toEqual([]);
    expect(result.applied).toMatchObject([{ action: "create", key: body.name }]);
    expect(writes).toEqual([{ method: "POST", path: "/v2/firewalls", body }]);
  });

  it("updates only the planned firewall's existing ID", async () => {
    const desired = await state();
    const observed = { firewalls: [fw({ inbound_rules: [] })] };
    const { fetch, writes } = reads(observed.firewalls);
    const provider = createFirewallProvider(context(desired, fetch));
    const result = await provider.apply(changes(provider.diff(desired, observed)), observed);
    expect(result.failed).toEqual([]);
    expect(writes).toEqual([{ method: "PUT", path: `/v2/firewalls/${firewallId}`, body }]);
  });

  it("does not report success until the provider confirms the attachment is effective", async () => {
    const desired = await state();
    const observed = { firewalls: [] };
    const { fetch, writes } = reads([], liveTarget, () => fw({ pending_changes: [{ droplet_id: 12, removing: false, status: "waiting" }] }));
    const provider = createFirewallProvider(context(desired, fetch));
    const result = await provider.apply(changes(provider.diff(desired, observed)), observed);
    expect(result.applied).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(writes).toHaveLength(1);
  });

  it.each(["check", "drift"] as const)("cannot write during %s even when handed a valid create", async (mode) => {
    const desired = await state();
    const observed = { firewalls: [] };
    const { fetch, writes } = reads([]);
    const provider = createFirewallProvider(context(desired, fetch, mode));
    await expect(provider.apply(changes(provider.diff(desired, observed)), observed)).rejects.toThrow("refusing create");
    expect(writes).toEqual([]);
  });

  it("never deletes even a correctly named and attached managed firewall", async () => {
    const desired = await state();
    const observed = { firewalls: [fw({ inbound_rules: [] })] };
    const { fetch, writes } = reads(observed.firewalls);
    const provider = createFirewallProvider(context(desired, fetch));
    const [update] = changes(provider.diff(desired, observed));
    await expect(provider.apply([{ ...update!, action: "delete" }], observed)).rejects.toThrow("refusing delete");
    expect(writes).toEqual([]);
  });

  it("adds the managed firewall without editing an already attached legacy firewall", async () => {
    const desired = await state();
    const observed = { firewalls: [fw({ name: "legacy-firewall", id: "other" })] };
    const { fetch, writes } = reads(observed.firewalls);
    const provider = createFirewallProvider(context(desired, fetch));
    const result = await provider.apply(changes(provider.diff(desired, observed)), observed);
    expect(result.failed).toEqual([]);
    expect(writes).toEqual([{ method: "POST", path: "/v2/firewalls", body }]);
  });

  it("does not write if a legacy firewall appears after the plan without the overlap warning", async () => {
    const desired = await state();
    const observed = { firewalls: [] };
    const { fetch, writes } = reads([fw({ name: "late-firewall" })]);
    const provider = createFirewallProvider(context(desired, fetch));
    const result = await provider.apply(changes(provider.diff(desired, observed)), observed);
    expect(result.failed).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  it("does not write if the resolved droplet has been renamed since the plan", async () => {
    const desired = await state();
    const observed = { firewalls: [] };
    const { fetch, writes } = reads([], { id: 12, name: "retired.example.com", tags: [], region: { slug: "nyc1" } });
    const provider = createFirewallProvider(context(desired, fetch));
    const result = await provider.apply(changes(provider.diff(desired, observed)), observed);
    expect(result.failed).toHaveLength(1);
    expect(writes).toEqual([]);
  });
});

describe("allow.tunnel people (decision 38)", () => {
  it("admits the region's connector on a people-only port: WARP traffic arrives from the connector, with or without a route", async () => {
    const desired = await state();
    const spec = desired.droplets.find((d) => d.name === site)!.spec;
    spec.allow.tunnel = [{ port: { from: 8443, to: 8443, protocol: "tcp", raw: "8443/tcp" }, who: [{ kind: "group", name: "admins" }] }];
    const plan = planFirewall(desired, { firewalls: [] });
    expect(errors(plan)).toEqual([]);
    const inbound = (changes(plan)[0]!.after as { inbound_rules: unknown[] }).inbound_rules;
    expect(inbound).toContainEqual({ protocol: "tcp", ports: "8443", sources: { droplet_ids: [15] } });
  });
});
