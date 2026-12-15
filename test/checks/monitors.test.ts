// Owners and monitored paths (decisions 26 and 29), and health: probes (decision 28). The example
// checkout has a oneuptime section, so its rules are errors there; `ungated` removes the section
// to show they are warnings until it is added (the live data repo had neither on 2026-11-30).

import { describe, expect, it } from "vitest";
import { checkConfig, checkDesired } from "../../src/checks/index.js";
import { buildDesired } from "../../src/core/desired.js";
import type { Diagnostic } from "../../src/core/diagnostics.js";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import { exampleWith, observedDroplet } from "../helpers.js";

const f = (name: string) => `droplets/${name}.yaml`;
const pick = (ds: Diagnostic[]) => ds.map(({ level, code, file, path, droplet }) => ({ level, code, file, path, droplet }));
const only = (code: string) => (ds: Diagnostic[]) => ds.filter((d) => d.code === code);

/** The account.yaml oneuptime section removed (and its comment), as in a repo that has none yet. */
function ungated(files: InfraFiles): InfraFiles {
  const acc = files["account.yaml"]!.replace(/\n(#.*\n)*oneuptime:\n(  .*\n)+/, "\n");
  if (acc.includes("oneuptime")) throw new Error("fixture: oneuptime section not removed");
  return { ...files, "account.yaml": acc };
}

async function config(changes: Record<string, string | null> = {}, opts: { gated?: boolean } = {}): Promise<InfraConfig> {
  const files = await exampleWith(changes);
  const r = loadInfraFiles(opts.gated === false ? ungated(files) : files);
  if (!r.config) throw new Error(`fixture does not load: ${JSON.stringify(r.diagnostics)}`);
  return r.config;
}

const site = (name: string, ...lines: string[]) => [`name: ${name}`, "ssh: [admins]", ...lines].join("\n") + "\n";

describe("owners (decision 26)", () => {
  it("accepts groups and emails in the account's domain", async () => {
    const c = await config({ [f("x.example.com")]: site("x.example.com", "owners: [admins, Tools-Owner@example.com]", "health: { tcp: 22 }") });
    expect(checkConfig(c)).toEqual([]);
  });

  it("always rejects an unknown group, an email outside email_domain and staff, everyone, token: and ip: (also without the oneuptime section)", async () => {
    for (const gated of [true, false]) {
      const c = await config(
        { [f("x.example.com")]: site("x.example.com", "owners: [nobody, someone@example.org, staff, everyone, token:ci-prod, ip:192.0.2.1, admins]", "monitors: []") },
        { gated },
      );
      const ds = checkConfig(c);
      expect(pick(ds), `gated ${gated}`).toEqual([
        { level: "error", code: "unknown-group", file: f("x.example.com"), path: "owners[0]", droplet: "x.example.com" },
        { level: "error", code: "email-domain", file: f("x.example.com"), path: "owners[1]", droplet: "x.example.com" },
        { level: "error", code: "owners-not-person", file: f("x.example.com"), path: "owners[2]", droplet: "x.example.com" },
        { level: "error", code: "owners-not-person", file: f("x.example.com"), path: "owners[3]", droplet: "x.example.com" },
        { level: "error", code: "owners-not-person", file: f("x.example.com"), path: "owners[4]", droplet: "x.example.com" },
        { level: "error", code: "owners-not-person", file: f("x.example.com"), path: "owners[5]", droplet: "x.example.com" },
      ]);
      expect(ds[2]!.message).toContain("staff can't own a droplet");
      expect(ds[5]!.message).toContain("ip:192.0.2.1");
    }
  });

  it("a droplet with a monitor and no owners: an error with the oneuptime section, a warning without it", async () => {
    const changes = {
      [f("x.example.com")]: site("x.example.com", "web:", "  access:", "    /: [everyone]"),
      [f("y.example.com")]: site("y.example.com", "health: { tcp: 22 }"),
      // No monitor: no owners needed.
      [f("z.example.com")]: site("z.example.com", "web:", "  access:", "    /: [everyone]", "monitors: []"),
    };
    for (const [gated, level] of [
      [true, "error"],
      [false, "warning"],
    ] as const) {
      const ds = only("owners-missing")(checkConfig(await config(changes, { gated })));
      expect(pick(ds), `gated ${gated}`).toEqual([
        { level, code: "owners-missing", file: f("x.example.com"), path: "owners", droplet: "x.example.com" },
        { level, code: "owners-missing", file: f("y.example.com"), path: "owners", droplet: "y.example.com" },
      ]);
      expect(ds[0]!.message).toContain("x.example.com gets a monitor but has no owners");
      if (!gated) expect(ds[0]!.message).toContain("an error once account.yaml has a oneuptime section");
    }
  });
});

describe("a monitored path must not need a login (decision 29)", () => {
  /** The monitor-health-weak diagnostics of one droplet: [path, message]. */
  async function weak(changes: Record<string, string>, droplet: string, gated = true) {
    const ds = only("monitor-health-weak")(checkConfig(await config(changes, { gated })));
    return ds.filter((d) => d.droplet === droplet);
  }

  it("is an error with the oneuptime section and a warning without it, with the fix in the message", async () => {
    const changes = { [f("tools.example.net")]: site("tools.example.net", "owners: [admins]", "web:", "  access:", "    /: [staff]") };
    const gatedDs = await weak(changes, "tools.example.net");
    expect(pick(gatedDs)).toEqual([{ level: "error", code: "monitor-health-weak", file: f("tools.example.net"), path: "web.health_path", droplet: "tools.example.net" }]);
    expect(gatedDs[0]!.message).toMatch(/^\/ on tools\.example\.net needs a login \(web\.access \/\): the monitor only sees the staff login \(302\)/);
    expect(gatedDs[0]!.message).toContain('"/healthz": [everyone]');
    expect(gatedDs[0]!.message).toContain("monitors: []");
    const ungatedDs = await weak(changes, "tools.example.net", false);
    expect(ungatedDs.map((d) => d.level)).toEqual(["warning"]);
  });

  it("flags a path open only to a service token, at the explicit monitor", async () => {
    const ds = await weak(
      { [f("tools.example.net")]: site("tools.example.net", "owners: [admins]", "web:", "  access:", "    /: [staff]", "    /api: [token:uptime]", "monitors:", "  - hostname: tools.example.net", "    path: /api/health") },
      "tools.example.net",
    );
    expect(ds.map((d) => [d.path, d.message.split(". ")[0]])).toEqual([
      ["monitors[0]", "/api/health on tools.example.net is open only to service tokens, IP ranges or droplet callers (web.access /api): the monitor is refused whatever the app does"],
    ]);
  });

  it("flags a health path under a login rule; not one under a rule open to everyone", async () => {
    const changes = {
      [f("shop.example.com")]: site(
        "shop.example.com",
        "owners: [admins]",
        "web:",
        "  health_path: /admin/health",
        "  access:",
        "    /: [everyone]",
        "    /admin: [staff]",
        "monitors:",
        "  - hostname: shop.example.com",
        "  - hostname: shop.example.com",
        "    path: /",
      ),
      [f("tools.example.net")]: site("tools.example.net", "owners: [admins]", "web:", "  health_path: /status", "  access:", "    /: [staff]", "    /status: [everyone]"),
    };
    expect((await weak(changes, "tools.example.net")).length).toBe(0);
    expect((await weak(changes, "shop.example.com")).map((d) => [d.path, d.message.split(". ")[0]])).toEqual([
      ["monitors[0]", "/admin/health on shop.example.com needs a login (web.access /admin): the monitor only sees the staff login (302), so it stays up while the app is down"],
    ]);
  });

  it("flags a group or email rule (they need a login) and a path open only to IP ranges", async () => {
    const ds = await weak(
      {
        [f("tools.example.net")]: site(
          "tools.example.net",
          "owners: [admins]",
          "web:",
          "  access:",
          "    /: [everyone]",
          "    /reports: [shop-team, tools-owner@example.com]",
          "    /office: [ip:192.0.2.10]",
          "monitors:",
          "  - hostname: tools.example.net",
          "  - hostname: tools.example.net",
          "    path: /reports/daily",
          "  - hostname: tools.example.net",
          "    path: /office",
        ),
      },
      "tools.example.net",
    );
    expect(ds.map((d) => [d.path, d.message.split(". ")[0]])).toEqual([
      ["monitors[1]", expect.stringMatching(/^\/reports\/daily on tools\.example\.net needs a login \(web\.access \/reports\)/)],
      ["monitors[2]", "/office on tools.example.net is open only to service tokens, IP ranges or droplet callers (web.access /office): the monitor is refused whatever the app does"],
    ]);
  });

  it("flags a login path on an extra hostname of a site open to everyone: the tunnel answers 404 there", async () => {
    const ds = await weak(
      {
        [f("shop.example.com")]: site(
          "shop.example.com",
          "owners: [admins]",
          "web:",
          "  hostnames: [shop.example.net]",
          "  access:",
          "    /: [everyone]",
          "    /admin: [staff]",
          "monitors:",
          "  - hostname: shop.example.com",
          "    path: /",
          "  - hostname: shop.example.net",
          "    path: /",
          "  - hostname: shop.example.net",
          "    path: /admin/health",
        ),
      },
      "shop.example.com",
    );
    expect(ds.map((d) => [d.path, d.message.split(". ")[0]])).toEqual([
      ["monitors[2]", "/admin/health needs a login on shop.example.com, so the tunnel answers 404 for it on shop.example.net: the monitor never sees the app"],
    ]);
  });

  it("counts /healthcheck/ open to everyone on the droplet's own name only: a staff site's brand hostname is flagged", async () => {
    const ds = await weak(
      { [f("tools.example.net")]: site("tools.example.net", "owners: [admins]", "web:", "  hostnames: [tools-brand.example.com]", "  access:", "    /: [staff]", "    /healthcheck/: [everyone]") },
      "tools.example.net",
    );
    expect(ds.map((d) => [d.path, d.message.split(". ")[0]])).toEqual([
      ["web.health_path", "/healthcheck/ on tools-brand.example.com needs a login (web.access /): the monitor only sees the staff login (302), so it stays up while the app is down"],
    ]);
  });

  it("is silent with monitors: []", async () => {
    expect(await weak({ [f("tools.example.net")]: site("tools.example.net", "web:", "  access:", "    /: [staff]", "monitors: []") }, "tools.example.net")).toEqual([]);
  });
});

describe("a checkout from before owners (the live data repo on 2026-11-30)", () => {
  // No oneuptime section, no owners anywhere, a staff site whose health path needs a login: the
  // checks must keep passing (warnings only) until the owners PR has merged and the section is added.
  const legacy = {
    [f("shop.example.com")]: site("shop.example.com", "env: prod", "web:", "  hostnames: [shop.example.net]", "  access:", "    /: [everyone]", "    /admin: [staff]"),
    [f("staging-shop.example.com")]: site("staging-shop.example.com", "profile: ubuntu-6", "env: staging", "web:", "  access:", "    /: [staff]", "    /healthcheck/: [everyone]"),
    [f("tools.example.net")]: site("tools.example.net", "env: internal", "web:", "  access:", "    /: [staff]", "    /api/health: [ip:192.0.2.1]"),
    [f("worker.example.com")]: site("worker.example.com", "env: prod", "swarm:", "  cluster: jobs", "  role: manager"),
  };

  it("has no errors without the oneuptime section, only warnings", async () => {
    const ds = checkConfig(await config(legacy, { gated: false }));
    expect(ds.filter((d) => d.level === "error")).toEqual([]);
    expect(ds.map((d) => [d.code, d.droplet])).toEqual([
      ["owners-missing", "shop.example.com"],
      ["owners-missing", "staging-shop.example.com"],
      ["owners-missing", "tools.example.net"],
      ["monitor-health-weak", "tools.example.net"],
    ]);
    expect(ds.every((d) => d.level === "warning")).toBe(true);
  });

  it("fails on the same files once the section is added", async () => {
    const ds = checkConfig(await config(legacy));
    expect(ds.filter((d) => d.level === "error").map((d) => [d.code, d.droplet])).toEqual([
      ["owners-missing", "shop.example.com"],
      ["owners-missing", "staging-shop.example.com"],
      ["owners-missing", "tools.example.net"],
      ["monitor-health-weak", "tools.example.net"],
    ]);
  });
});

describe("health: needs a probe in its region (decision 28)", () => {
  const live = (region: string) => [
    observedDroplet("db.example.com", { id: 1 }),
    observedDroplet("shop.example.com", { id: 2 }),
    observedDroplet("worker.example.com", { id: 3, region, privateIpv4: "10.0.0.13" }),
    observedDroplet("tools.example.net", { id: 4, region: "blr1" }),
  ];

  it("passes in a region with a probe", async () => {
    expect(checkDesired(buildDesired(await config(), live("nyc1")))).toEqual([]);
  });

  it("errors in a region with no probe, and for a new droplet whose env's region has none", async () => {
    const c = await config({ [f("new.example.com")]: site("new.example.com", "profile: ubuntu-4", "env: staging", "owners: [admins]", "health: { tcp: 22 }") });
    const ds = only("health-no-probe")(checkDesired(buildDesired(c, live("nyc3"))));
    expect(pick(ds)).toEqual([
      { level: "error", code: "health-no-probe", file: f("new.example.com"), path: "health", droplet: "new.example.com" },
      { level: "error", code: "health-no-probe", file: f("worker.example.com"), path: "health", droplet: "worker.example.com" },
    ]);
    expect(ds[1]!.message).toContain("nyc3 has no OneUptime probe in account.yaml oneuptime.probes (probes: nyc1)");
  });

  it("is not checked without the oneuptime section (nothing is monitored yet)", async () => {
    expect(only("health-no-probe")(checkDesired(buildDesired(await config({}, { gated: false }), live("nyc3"))))).toEqual([]);
  });
});
