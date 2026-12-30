import { describe, expect, it } from "vitest";
import { checkChange, checkConfig, checkDesired } from "../../src/checks/index.js";
import { buildDesired } from "../../src/core/desired.js";
import type { Diagnostic } from "../../src/core/diagnostics.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import type { ObservedDroplet } from "../../src/core/observed.js";
import { exampleWith, observedDroplet } from "../helpers.js";

async function config(changes: Record<string, string | null> = {}): Promise<InfraConfig> {
  const r = loadInfraFiles(await exampleWith(changes));
  if (!r.config) throw new Error(`fixture does not load: ${JSON.stringify(r.diagnostics)}`);
  return r.config;
}

const f = (name: string) => `droplets/${name}.yaml`;
const codes = (ds: Diagnostic[]) => ds.map((d) => d.code);
const pick = (ds: Diagnostic[]) => ds.map(({ level, code, file, path, droplet }) => ({ level, code, file, path, droplet }));

/** Every droplet of the example checkout that has no profile exists; the two with profiles don't yet. */
const EXISTING: ObservedDroplet[] = [
  observedDroplet("db.example.com", { id: 1, privateIpv4: "10.0.0.11", publicIpv4: "203.0.113.11" }),
  observedDroplet("shop.example.com", { id: 2, privateIpv4: "10.0.0.12", publicIpv4: "203.0.113.12" }),
  observedDroplet("worker.example.com", { id: 3, privateIpv4: "10.0.0.13", publicIpv4: "203.0.113.13" }),
  observedDroplet("tools.example.net", { id: 4, region: "blr1", privateIpv4: "10.0.0.14", publicIpv4: "198.51.100.14" }),
];

describe("checkConfig", () => {
  it("passes the example checkout", async () => {
    expect(checkConfig(await config())).toEqual([]);
  });

  it("reports a name outside the account zones and flattened-name collisions", async () => {
    const c = await config({
      "droplets/build.example.org.yaml": "name: build.example.org\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\n",
      "droplets/a.b.example.com.yaml": "name: a.b.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\n",
      "droplets/a-b.example.com.yaml": "name: a-b.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\n",
    });
    const ds = checkConfig(c);
    expect(pick(ds)).toEqual([
      { level: "error", code: "name-collision", file: f("a.b.example.com"), path: "name", droplet: "a.b.example.com" },
      { level: "error", code: "naming", file: f("build.example.org"), path: "name", droplet: "build.example.org" },
    ]);
    expect(ds[0]!.message).toContain("ssh-a-b.example.com");
    expect(ds[1]!.message).toContain("not a domain in any account zone");
  });

  it("allows a multi-level droplet name without a site, but not as a site hostname", async () => {
    expect(checkConfig(await config({ "droplets/staging.app.example.com.yaml": "name: staging.app.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\n" }))).toEqual([]);
    const ds = checkConfig(await config({ "droplets/staging.app.example.com.yaml": "name: staging.app.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nweb:\n  access:\n    /: [staff]\n" }));
    expect(pick(ds)).toEqual([{ level: "error", code: "not-one-level", file: f("staging.app.example.com"), path: "name", droplet: "staging.app.example.com" }]);
    expect(ds[0]!.message).toContain("Use staging-app.example.com");
  });

  it("requires one-level hostnames and routes in an account zone", async () => {
    const ds = checkConfig(
      await config({
        "droplets/app.example.com.yaml": [
          "name: app.example.com",
          "repo: https://github.com/example-org/app",
          "env: prod",
          "ssh: [admins]",
          "web:",
          "  hostnames: [x.y.example.net, app.example.org]",
          "  access:",
          '    "/": [staff]',
          "allow:",
          "  tunnel:",
          "    - route: pg.app.example.com",
          "      port: 5432/tcp",
          "      who: [service-token:etl]",
        ].join("\n"),
      }),
    );
    expect(pick(ds).map((d) => [d.code, d.path])).toEqual([
      ["not-one-level", "web.hostnames[0]"],
      ["not-in-zone", "web.hostnames[1]"],
      ["not-one-level", "allow.tunnel[0].route"],
    ]);
  });

  it("rejects a hostname or route claimed twice or equal to another droplet's name", async () => {
    const ds = checkConfig(
      await config({
        "droplets/app.example.com.yaml": [
          "name: app.example.com",
          "repo: https://github.com/example-org/app",
          "env: prod",
          "ssh: [admins]",
          "web:",
          "  hostnames: [shop.example.net, tools.example.net]",
          "  access:",
          '    "/": [everyone]',
          "allow:",
          "  tunnel:",
          "    - route: db-etl.example.com",
          "      port: 5432/tcp",
          "      who: [service-token:etl]",
        ].join("\n"),
      }),
    );
    // Sorted by the contested name; a name claimed twice is reported on both files, a droplet's own name always wins.
    expect(pick(ds).map((d) => [d.code, d.file, d.path])).toEqual([
      ["hostname-claimed", f("app.example.com"), "allow.tunnel[0].route"],
      ["hostname-claimed", f("db.example.com"), "allow.tunnel[0].route"],
      ["hostname-claimed", f("app.example.com"), "web.hostnames[0]"],
      ["hostname-claimed", f("shop.example.com"), "web.hostnames[0]"],
      ["hostname-claimed", f("app.example.com"), "web.hostnames[1]"],
    ]);
    expect(ds[0]!.message).toBe(
      "db-etl.example.com is claimed more than once (a tunnel route in droplets/db.example.com.yaml (allow.tunnel[0].route)); a name can be served by one droplet only",
    );
    expect(ds[4]!.message).toBe("tools.example.net is the name of droplet tools.example.net; it can't also be a site hostname here");
  });

  it("reports unknown profiles, callers and service tokens with the exact field", async () => {
    const ds = checkConfig(
      await config({
        "droplets/app.example.com.yaml": [
          "name: app.example.com",
          "repo: https://github.com/example-org/app",
          "env: prod",
          "ssh: [admins]",
          "profile: ubuntu-99",
          "web:",
          "  access:",
          '    "/": [everyone]',
          "    /api: [token:nope]",
          "allow:",
          "  droplet:",
          "    - from: ghost.example.com",
          "      ports: [80/tcp]",
          "  tunnel:",
          "    - route: app-db.example.com",
          "      port: 5432/tcp",
          "      who: [staff, service-token:missing]",
        ].join("\n"),
      }),
    );
    expect(pick(ds)).toEqual([
      { level: "error", code: "unknown-profile", file: f("app.example.com"), path: "profile", droplet: "app.example.com" },
      { level: "error", code: "unknown-droplet", file: f("app.example.com"), path: "allow.droplet[0].from", droplet: "app.example.com" },
      { level: "error", code: "unknown-service-token", file: f("app.example.com"), path: "allow.tunnel[0].who[1]", droplet: "app.example.com" },
      { level: "error", code: "unknown-service-token", file: f("app.example.com"), path: 'web.access["/api"][0]', droplet: "app.example.com" },
    ]);
    expect(ds[0]!.message).toContain("available: ubuntu-4, ubuntu-6");
    expect(ds[1]!.message).toContain("ghost.example.com has no droplet file (droplets/ghost.example.com.yaml)");
    expect(ds[2]!.message).toContain('service token "missing" is not in account.yaml cloudflare.service_tokens');
    expect(ds[3]!.message).toBe('service token "nope" is not in account.yaml cloudflare.service_tokens (known: ci-internal, ci-prod, ci-staging, etl, uptime)');
  });


  it("accepts /udp only without service tokens (people use WARP), and says why", async () => {
    const tunnel = (who: string, route = false) =>
      ["name: app.example.com", "repo: https://github.com/example-org/app", "env: prod", "ssh: [admins]", "allow:", "  tunnel:", ...(route ? ["    - route: app-m.example.com", "      port: 9100/udp"] : ["    - port: 9100/udp"]), `      who: ${who}`].join("\n");
    for (const who of ["[staff]", "[admins, ops@example.com]"]) expect(checkConfig(await config({ "droplets/app.example.com.yaml": tunnel(who) }))).toEqual([]);
    for (const who of ["[service-token:etl]", "[staff, service-token:etl]"]) {
      const ds = checkConfig(await config({ "droplets/app.example.com.yaml": tunnel(who, true) }));
      expect(pick(ds)).toEqual([{ level: "error", code: "udp-with-service-token", file: f("app.example.com"), path: "allow.tunnel[0].port", droplet: "app.example.com" }]);
      expect(ds[0]!.message).toContain("Service tokens are TCP only");
      expect(ds[0]!.message).toContain("over WARP");
    }
  });

  it("needs a manager in every swarm cluster", async () => {
    const ds = checkConfig(await config({ "droplets/worker.example.com.yaml": "name: worker.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nenv: prod\nswarm:\n  cluster: jobs\n" }));
    expect(pick(ds).map((d) => [d.code, d.file, d.path])).toEqual([
      ["swarm-no-manager", f("worker-2.example.com"), "swarm.role"],
      ["swarm-no-manager", f("worker.example.com"), "swarm.role"],
    ]);
    expect(ds[0]!.message).toContain('swarm cluster "jobs" has no manager (members: worker-2.example.com, worker.example.com)');
  });

  it("needs swarm members to agree on encrypted_overlay (reported on the minority)", async () => {
    const ds = checkConfig(
      await config({
        "droplets/worker-2.example.com.yaml": "name: worker-2.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nprofile: ubuntu-4\nenv: prod\nswarm:\n  cluster: jobs\n  encrypted_overlay: true\n",
        "droplets/worker-3.example.com.yaml": "name: worker-3.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nenv: prod\nswarm:\n  cluster: jobs\n",
      }),
    );
    expect(pick(ds).map((d) => [d.code, d.file, d.path])).toEqual([["swarm-overlay-mismatch", f("worker-2.example.com"), "swarm.encrypted_overlay"]]);
    expect(ds[0]!.message).toContain("true in worker-2.example.com; false in worker-3.example.com, worker.example.com");
  });
});

describe("checkDesired", () => {
  it("only notes nothing unusual for the example checkout", async () => {
    expect(checkDesired(buildDesired(await config(), EXISTING))).toEqual([]);
  });

  it("warns that a cross-region caller's PUBLIC IP will be allowed", async () => {
    const c = await config({
      "droplets/db.example.com.yaml": "name: db.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nenv: prod\nallow:\n  droplet:\n    - from: tools.example.net\n      ports: [5432/tcp]\n",
    });
    const ds = checkDesired(buildDesired(c, EXISTING));
    expect(pick(ds)).toEqual([{ level: "warning", code: "cross-region-caller", file: f("db.example.com"), path: "allow.droplet[0].from", droplet: "db.example.com" }]);
    expect(ds[0]!.message).toContain("tools.example.net is in blr1 and db.example.com is in nyc1");
    expect(ds[0]!.message).toContain("PUBLIC IP (198.51.100.14) on 5432/tcp");
  });

  it("says a new cross-region caller's public IP is known after create", async () => {
    const c = await config({
      "droplets/db.example.com.yaml": "name: db.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nenv: prod\nallow:\n  droplet:\n    - from: staging-shop.example.com\n      ports: [5432/tcp]\n",
    });
    const ds = checkDesired(buildDesired(c, EXISTING));
    expect(ds[0]!.message).toContain("PUBLIC IP (known after create)");
  });

  it("notes a profile on a droplet that already exists", async () => {
    const ds = checkDesired(buildDesired(await config(), [...EXISTING, observedDroplet("worker-2.example.com", { id: 5 })]));
    expect(pick(ds)).toEqual([{ level: "info", code: "profile-ignored", file: f("worker-2.example.com"), path: "profile", droplet: "worker-2.example.com" }]);
    expect(ds[0]!.message).toContain("create-only");
  });

  it("warns about a droplet in a region with no tunnel", async () => {
    const obs = EXISTING.map((d) => (d.name === "shop.example.com" ? { ...d, region: "fra1" } : d));
    const ds = checkDesired(buildDesired(await config(), obs));
    expect(pick(ds)).toContainEqual({ level: "warning", code: "region-without-tunnel", file: f("shop.example.com"), path: undefined, droplet: "shop.example.com" });
    expect(ds.find((d) => d.code === "region-without-tunnel")!.message).toContain("region fra1, which has no tunnel in account.yaml cloudflare.tunnels");
  });

  it("requires swarm members to share one region", async () => {
    const c = await config({ "droplets/worker-3.example.com.yaml": "name: worker-3.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nswarm:\n  cluster: jobs\n" });
    const obs = [...EXISTING, observedDroplet("worker-3.example.com", { id: 6, region: "blr1" })];
    const ds = checkDesired(buildDesired(c, obs));
    expect(pick(ds)).toEqual([{ level: "error", code: "swarm-region", file: f("worker-3.example.com"), path: "swarm.cluster", droplet: "worker-3.example.com" }]);
    expect(ds[0]!.message).toContain("nyc1 (worker-2.example.com, worker.example.com); blr1 (worker-3.example.com)");
  });

  it("ignores missing droplets and unknown callers (other checks report them)", async () => {
    const c = await config({
      "droplets/db.example.com.yaml": "name: db.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nallow:\n  droplet:\n    - from: shop.example.com\n      ports: [5432/tcp]\n",
    });
    // db is missing in DigitalOcean (desired reports droplet-not-found); nothing to add here.
    expect(checkDesired(buildDesired(c, EXISTING.filter((d) => d.name !== "db.example.com")))).toEqual([]);
  });
});

describe("checkChange", () => {
  it("is silent when nothing was removed", async () => {
    const c = await config();
    expect(checkChange(c, c, buildDesired(c, EXISTING))).toEqual([]);
  });

  it("warns when the last of the login settings goes, since nothing would clean up after it", async () => {
    const withKeys = async (cloudflare: object) => {
      const c = await config();
      return { ...c, account: { ...c.account, cloudflare: { ...c.account.cloudflare, ...cloudflare } } };
    };
    const change = async (base: object, head: object) => pick(checkChange(await withKeys(base), await withKeys(head), buildDesired(await config(), EXISTING)));
    const warned = [{ level: "warning", code: "login-zones-gone", file: "account.yaml", path: "cloudflare", droplet: undefined }];
    expect(await change({ login_zones: ["example.com"] }, {})).toEqual(warned);
    expect(await change({ warp_zones: ["example.net"] }, {})).toEqual(warned);
    expect(await change({ login_zones: ["example.com"] }, { warp_zones: [] })).toEqual([]);
    expect(await change({ warp_zones: [] }, {})).toEqual([]);
    expect(await change({}, { login_zones: [] })).toEqual([]);
  });

  it("fails a removed droplet file while the droplet still exists in DigitalOcean (decision 15)", async () => {
    const base = await config();
    const head = await config({ "droplets/tools.example.net.yaml": null });
    const ds = checkChange(base, head, buildDesired(head, EXISTING));
    expect(pick(ds)).toEqual([{ level: "error", code: "removed-droplet-exists", file: f("tools.example.net"), path: undefined, droplet: "tools.example.net" }]);
    expect(ds[0]!.message).toContain("(id 4, blr1) still exists in DigitalOcean");
    expect(ds[0]!.message).toContain("delete the droplet by hand first, then remove its file");
  });

  it("warns what a removal cleans up once the droplet is gone", async () => {
    const base = await config();
    const head = await config({ "droplets/tools.example.net.yaml": null });
    const ds = checkChange(base, head, buildDesired(head, EXISTING.filter((d) => d.name !== "tools.example.net")));
    expect(pick(ds)).toEqual([{ level: "warning", code: "droplet-file-removed", file: f("tools.example.net"), path: undefined, droplet: "tools.example.net" }]);
    expect(ds[0]!.message).toContain("SSH route, private name, site");
    expect(ds[0]!.message).toContain("Access apps), and its ssh config entry");
    expect(ds[0]!.message).not.toMatch(/monitor/i);
    expect(ds[0]!.message).not.toContain("by hand");
  });

  it("fails removing a droplet that other files still list as a caller, naming each field", async () => {
    const base = await config();
    const head = await config({ "droplets/shop.example.com.yaml": null });
    const ds = checkChange(base, head, buildDesired(head, EXISTING.filter((d) => d.name !== "shop.example.com")));
    expect(codes(ds)).toEqual(["removed-droplet-referenced", "droplet-file-removed"]);
    expect(ds[0]!.message).toContain("droplets/db.example.com.yaml allow.droplet[0].from");
  });

  it("fails removing a droplet that another file's web.access still names as a droplet caller (decision 39)", async () => {
    const app = ["name: app.example.com", "repo: https://github.com/example-org/app", "env: prod", "ssh: [admins]", "web:", "  access:", '    "/": [staff]', "    /api: [token:uptime, droplet:tools.example.net]", ""].join("\n");
    const base = await config({ "droplets/app.example.com.yaml": app });
    const head = await config({ "droplets/app.example.com.yaml": app, "droplets/tools.example.net.yaml": null });
    const ds = checkChange(base, head, buildDesired(head, EXISTING.filter((d) => d.name !== "tools.example.net")));
    expect(pick(ds)).toEqual([
      { level: "error", code: "removed-droplet-referenced", file: f("tools.example.net"), path: undefined, droplet: "tools.example.net" },
      { level: "warning", code: "droplet-file-removed", file: f("tools.example.net"), path: undefined, droplet: "tools.example.net" },
    ]);
    expect(ds[0]!.message).toContain('still list tools.example.net as a caller: droplets/app.example.com.yaml web.access["/api"][1]. Remove those entries');
  });

  it("fails safe when the droplets could not be read", async () => {
    const base = await config();
    const head = await config({ "droplets/tools.example.net.yaml": null });
    const ds = checkChange(base, head, undefined);
    expect(pick(ds)).toEqual([{ level: "error", code: "removed-droplet-unverified", file: f("tools.example.net"), path: undefined, droplet: "tools.example.net" }]);
  });

  it("treats a renamed file as a removal: the old droplet must be renamed or deleted first", async () => {
    const base = await config();
    const head = await config({ "droplets/tools.example.net.yaml": null, "droplets/tools2.example.net.yaml": "name: tools2.example.net\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\n" });
    expect(codes(checkChange(base, head, buildDesired(head, EXISTING)))).toEqual(["removed-droplet-exists"]);
  });

  it("notes a changed profile on an existing droplet, but not on one still to be created", async () => {
    const base = await config();
    const head = await config({
      "droplets/shop.example.com.yaml": (await exampleWith({}))["droplets/shop.example.com.yaml"]!.replace("env: prod", "profile: ubuntu-6\nenv: prod"),
      "droplets/worker-2.example.com.yaml": "name: worker-2.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nprofile: ubuntu-6\nenv: prod\nswarm:\n  cluster: jobs\n",
    });
    const ds = checkChange(base, head, buildDesired(head, EXISTING));
    expect(pick(ds)).toEqual([{ level: "info", code: "profile-changed", file: f("shop.example.com"), path: "profile", droplet: "shop.example.com" }]);
    expect(ds[0]!.message).toContain("from (none) to ubuntu-6");
  });
});

describe("SSH access (decision 18)", () => {
  const ACCOUNT = "account.yaml";
  /** The example account.yaml with its groups replaced. */
  const withGroups = async (groups: string): Promise<string> => {
    const text = (await exampleWith({}))[ACCOUNT]!;
    const i = text.indexOf("\ngroups:");
    expect(i).toBeGreaterThan(0);
    return `${text.slice(0, i)}\ngroups:\n${groups}`;
  };
  const shop = (ssh: string) => `name: app.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: ${ssh}\n`;

  it("passes groups and emails in the account's domain, staff and known tokens", async () => {
    expect(checkConfig(await config({ "droplets/app.example.com.yaml": shop("[admins, shop-team, someone@example.com]") }))).toEqual([]);
    expect(checkConfig(await config({ "droplets/app.example.com.yaml": shop("[staff, token:etl, token:ci-prod]") }))).toEqual([]);
  });

  it("rejects an unknown service token, with the known ones", async () => {
    const ds = checkConfig(await config({ "droplets/app.example.com.yaml": shop("[admins, token:ci-nope]") }));
    expect(pick(ds)).toEqual([{ level: "error", code: "unknown-service-token", file: f("app.example.com"), path: "ssh[1]", droplet: "app.example.com" }]);
    expect(ds[0]!.message).toContain("known: ci-internal, ci-prod, ci-staging, etl, uptime");
  });

  it("rejects everyone and ip: in ssh (web only)", async () => {
    let ds = checkConfig(await config({ "droplets/app.example.com.yaml": shop("[everyone]") }));
    expect(pick(ds)).toEqual([{ level: "error", code: "ssh-web-only", file: f("app.example.com"), path: "ssh[0]", droplet: "app.example.com" }]);
    expect(ds[0]!.message).toContain("everyone is web only");
    ds = checkConfig(await config({ "droplets/app.example.com.yaml": shop("[admins, ip:192.0.2.0/24]") }));
    expect(pick(ds)).toEqual([{ level: "error", code: "ssh-web-only", file: f("app.example.com"), path: "ssh[1]", droplet: "app.example.com" }]);
    expect(ds[0]!.message).toContain("ip:192.0.2.0/24: an IP range is web only");
  });

  describe("ip_groups (named address ranges, web.access only)", () => {
    const acct = async (groups: string) => `${(await exampleWith({}))[ACCOUNT]!.trimEnd()}\nip_groups:\n${groups}`;
    const site = (who: string) => `name: app.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nweb: {access: {/: [staff], /hook: ${who}}}\n`;
    const office = "  office: [192.0.2.0/24, 2001:db8::1]\n";

    it("passes a known name in web.access", async () => {
      expect(checkConfig(await config({ [ACCOUNT]: await acct(office), "droplets/app.example.com.yaml": site("[staff, ip:office]") }))).toEqual([]);
    });

    it("rejects an unknown name, with the known ones", async () => {
      const ds = checkConfig(await config({ [ACCOUNT]: await acct(office), "droplets/app.example.com.yaml": site("[ip:ofice]") }));
      expect(pick(ds)).toEqual([{ level: "error", code: "unknown-ip-group", file: f("app.example.com"), path: 'web.access["/hook"][0]', droplet: "app.example.com" }]);
      expect(ds[0]!.message).toContain("known: office");
    });

    it("rejects one in ssh and owners, as it does an address", async () => {
      const ds = checkConfig(await config({ [ACCOUNT]: await acct(office), "droplets/app.example.com.yaml": "name: app.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins, ip:office]\nowners: [admins, ip:office]\n" }));
      expect(ds.map((d) => d.code).sort()).toEqual(["owners-not-person", "ssh-web-only"]);
    });
  });

  it("rejects droplet: in ssh (a droplet caller is web only)", async () => {
    const ds = checkConfig(await config({ "droplets/app.example.com.yaml": shop("[admins, droplet:shop.example.com]") }));
    expect(pick(ds)).toEqual([{ level: "error", code: "ssh-web-only", file: f("app.example.com"), path: "ssh[1]", droplet: "app.example.com" }]);
    expect(ds[0]!.message).toContain("droplet:shop.example.com: a droplet caller is web only");
    expect(ds[0]!.message).toContain("token:<name>");
  });

  it("rejects droplet: in owners (owners are people)", async () => {
    const ds = checkConfig(await config({ "droplets/app.example.com.yaml": "name: app.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nowners: [admins, droplet:shop.example.com]\n" }));
    expect(pick(ds)).toEqual([{ level: "error", code: "owners-not-person", file: f("app.example.com"), path: "owners[1]", droplet: "app.example.com" }]);
    expect(ds[0]!.message).toContain("droplet:shop.example.com can't own a droplet");
    expect(ds[0]!.message).toContain("token:, ip: or droplet:");
  });

  it("rejects an unknown group, with the file, field and the known groups", async () => {
    const ds = checkConfig(await config({ "droplets/app.example.com.yaml": shop("[admins, devops]") }));
    expect(pick(ds)).toEqual([{ level: "error", code: "unknown-group", file: f("app.example.com"), path: "ssh[1]", droplet: "app.example.com" }]);
    expect(ds[0]!.message).toBe('group "devops" is not in account.yaml groups (known: admins, shop-team)');
  });

  it("treats a group name that is also an object property (constructor) as unknown, without crashing", async () => {
    const c = await config({ "droplets/app.example.com.yaml": shop("[admins, constructor]") });
    expect(codes(checkConfig(c))).toEqual(["unknown-group"]);
    expect(buildDesired(c, []).droplets.find((x) => x.name === "app.example.com")!.sshEmails).toEqual(["admin@example.com", "ops@example.com"]);
  });

  it("rejects an email outside email_domain in a droplet file (the exact domain, not a suffix)", async () => {
    const ds = checkConfig(
      await config({ "droplets/app.example.com.yaml": shop("[someone@example.net, someone@sub.example.com, x@example.com.example.net, ok@example.com]") }),
    );
    expect(pick(ds)).toEqual(
      ["ssh[0]", "ssh[1]", "ssh[2]"].map((path) => ({ level: "error", code: "email-domain", file: f("app.example.com"), path, droplet: "app.example.com" })),
    );
    expect(ds[0]!.message).toBe("someone@example.net is not an @example.com address: only example.com addresses (account.yaml email_domain) may be listed");
  });

  describe("external_people (outside addresses, web.access only)", () => {
    const groups = "  admins: [admin@example.com]\n  shop-team: [dev@example.com]\n";
    const site = (who: string, ssh = "[admins]") =>
      `name: app.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: ${ssh}\nweb:\n  origin: http://{ip}:80\n  access:\n    /:\n      - everyone\n    /admin: ${who}\n`;
    const acct = async (external: string) => `${await withGroups(groups)}external_people: ${external}\n`;

    it("allows a listed outside address in web.access", async () => {
      const ds = checkConfig(await config({ [ACCOUNT]: await acct("[seo@example.org]"), "droplets/app.example.com.yaml": site("[staff, seo@example.org]") }));
      expect(ds).toEqual([]);
    });

    it("rejects an outside address in web.access that isn't listed, and says where to list it", async () => {
      const ds = checkConfig(await config({ [ACCOUNT]: await acct("[seo@example.org]"), "droplets/app.example.com.yaml": site("[staff, other@example.org]") }));
      expect(pick(ds)).toEqual([{ level: "error", code: "email-domain", file: f("app.example.com"), path: "web.access[\"/admin\"][1]", droplet: "app.example.com" }]);
      expect(ds[0]!.message).toContain("must also be in account.yaml external_people");
    });

    it("never allows a listed outside address in ssh", async () => {
      const ds = checkConfig(await config({ [ACCOUNT]: await acct("[seo@example.org]"), "droplets/app.example.com.yaml": site("[staff]", "[admins, seo@example.org]") }));
      expect(pick(ds)).toEqual([{ level: "error", code: "email-domain", file: f("app.example.com"), path: "ssh[1]", droplet: "app.example.com" }]);
    });

    it("rejects an address of email_domain in external_people", async () => {
      const ds = checkConfig(await config({ [ACCOUNT]: await acct("[dev@example.com]") }));
      expect(ds.map(({ code, file, path }) => ({ code, file, path }))).toEqual([{ code: "external-in-domain", file: ACCOUNT, path: "external_people[0]" }]);
    });
  });

  it("rejects an email outside email_domain in a group, at its place in account.yaml", async () => {
    const ds = checkConfig(await config({ [ACCOUNT]: await withGroups("  admins: [admin@example.com]\n  shop-team: [dev@example.com, contractor@example.org]\n") }));
    expect(ds.map(({ level, code, file, path }) => ({ level, code, file, path }))).toEqual([
      { level: "error", code: "email-domain", file: ACCOUNT, path: "groups.shop-team[1]" },
    ]);
    expect(ds[0]!.message).toContain("contractor@example.org is not an @example.com address");
  });

  it("rejects an empty group (schema) and a group name that isn't lowercase", async () => {
    const r = loadInfraFiles(await exampleWith({ [ACCOUNT]: await withGroups("  admins: [admin@example.com]\n  shop-team: []\n") }));
    expect(r.config).toBeUndefined();
    expect(r.diagnostics.map(({ code, file, path, message }) => ({ code, file, path, message }))).toEqual([
      { code: "schema", file: ACCOUNT, path: "groups.shop-team", message: "a group must list at least one email" },
    ]);
    const bad = loadInfraFiles(await exampleWith({ [ACCOUNT]: await withGroups("  admins: [admin@example.com]\n  shop-team: [dev@example.com]\n  Ops: [ops@example.com]\n") }));
    expect(bad.diagnostics.map((d) => [d.code, d.file])).toContainEqual(["schema", ACCOUNT]);
  });

  it("rejects a missing or empty ssh list with the file and field (schema: blocks check and apply)", async () => {
    const missing = loadInfraFiles(await exampleWith({ "droplets/app.example.com.yaml": "name: app.example.com\nrepo: https://github.com/example-org/app\nenv: prod\n" }));
    expect(missing.config).toBeUndefined();
    expect(missing.diagnostics).toEqual([
      expect.objectContaining({ level: "error", code: "schema", file: f("app.example.com"), droplet: "app.example.com", message: expect.stringMatching(/^missing required key "ssh"/) }),
    ]);
    const empty = loadInfraFiles(await exampleWith({ "droplets/app.example.com.yaml": shop("[]") }));
    expect(empty.diagnostics).toEqual([
      expect.objectContaining({
        level: "error",
        code: "schema",
        file: f("app.example.com"),
        path: "ssh",
        line: 4,
        message: "ssh must list at least one entry: every droplet needs someone who can SSH in as ubuntu",
      }),
    ]);
    const odd = loadInfraFiles(await exampleWith({ "droplets/app.example.com.yaml": shop("[Admins, not an email]") }));
    expect(odd.diagnostics.map((d) => d.path)).toEqual(["ssh[0]", "ssh[1]"]);
  });

  it("checkConfig also rejects an empty list or group in a config built in code", async () => {
    const c = await config();
    c.account.groups = { ...c.account.groups, empty: [] };
    c.droplets[0]!.file.ssh = [];
    expect(codes(checkConfig(c)).sort()).toEqual(["group-empty", "ssh-missing"]);
  });

  it("checkConfig rejects a group named staff or everyone in a config built in code (the schema rejects it in a file)", async () => {
    const c = await config();
    c.account.groups = { ...c.account.groups, everyone: ["a@example.com"], staff: ["b@example.com"] };
    const ds = checkConfig(c);
    expect(ds.map(({ level, code, file, path }) => ({ level, code, file, path }))).toEqual([
      { level: "error", code: "group-reserved-name", file: ACCOUNT, path: "groups.everyone" },
      { level: "error", code: "group-reserved-name", file: ACCOUNT, path: "groups.staff" },
    ]);
    expect(ds[1]!.message).toContain('a group can\'t be named "staff"');
  });

  it("resolves a droplet's list in the desired state: groups expanded, lowercase, deduplicated, sorted", async () => {
    const c = await config({ "droplets/app.example.com.yaml": shop("[shop-team, Admin@example.com, admins]") });
    const d = buildDesired(c, []).droplets.find((x) => x.name === "app.example.com")!;
    expect(d.sshEmails).toEqual(["admin@example.com", "dev@example.com", "ops@example.com"]);
  });
});

describe("web access (decision 19)", () => {
  const app = (ssh: string, web: string[]) => ["name: app.example.com", "repo: https://github.com/example-org/app", "env: prod", `ssh: ${ssh}`, ...web].join("\n") + "\n";
  const site = (...access: string[]) => app("[admins]", ["web:", "  access:", ...access.map((a) => `    ${a}`)]);

  it("checks every who-list in web.access: groups, tokens and email domains", async () => {
    const ds = checkConfig(
      await config({
        "droplets/app.example.com.yaml": site('"/": [staff]', "/reports: [admins, devops]", "/api: [token:nope, ip:192.0.2.1]", "/Team/: [someone@example.net]"),
      }),
    );
    expect(pick(ds)).toEqual([
      { level: "error", code: "unknown-group", file: f("app.example.com"), path: 'web.access["/reports"][1]', droplet: "app.example.com" },
      { level: "error", code: "unknown-service-token", file: f("app.example.com"), path: 'web.access["/api"][0]', droplet: "app.example.com" },
      { level: "error", code: "email-domain", file: f("app.example.com"), path: 'web.access["/Team/"][0]', droplet: "app.example.com" },
    ]);
  });

  it("allows everyone and ip: on the web", async () => {
    expect(checkConfig(await config({ "droplets/app.example.com.yaml": site('"/": [everyone]', "/hook: [ip:192.0.2.0/24, token:uptime]") }))).toEqual([]);
  });

  it("accepts a droplet: caller that names a droplet file, itself included (decision 39)", async () => {
    expect(checkConfig(await config({ "droplets/app.example.com.yaml": site('"/": [staff]', "/api: [droplet:shop.example.com, droplet:app.example.com, ip:192.0.2.1]") }))).toEqual([]);
  });

  it("rejects a droplet: caller with no droplet file, at the entry, pointing to ip:", async () => {
    const ds = checkConfig(await config({ "droplets/app.example.com.yaml": site('"/": [staff]', "/api: [token:uptime, droplet:gone.example.com]") }));
    expect(pick(ds)).toEqual([{ level: "error", code: "unknown-droplet", file: f("app.example.com"), path: 'web.access["/api"][1]', droplet: "app.example.com" }]);
    expect(ds[0]!.message).toBe(
      "gone.example.com has no droplet file (droplets/gone.example.com.yaml); a droplet caller must be a managed droplet (use ip:<address> for an outside address)",
    );
  });

  it("requires everyone to stand alone", async () => {
    const ds = checkConfig(await config({ "droplets/app.example.com.yaml": site('"/": [everyone, staff]') }));
    expect(pick(ds)).toEqual([{ level: "error", code: "everyone-mixed", file: f("app.example.com"), path: 'web.access["/"]', droplet: "app.example.com" }]);
    expect(ds[0]!.message).toContain("list it alone (got [everyone, staff])");
  });

  it("rejects an empty who-list in a config built in code (the schema rejects it in a file)", async () => {
    const c = await config({ "droplets/app.example.com.yaml": site('"/": [staff]', "/admin: [admins]") });
    c.droplets.find((d) => d.file.name === "app.example.com")!.file.web!.access[1]!.who = [];
    expect(pick(checkConfig(c))).toEqual([
      { level: "error", code: "who-list-empty", file: f("app.example.com"), path: 'web.access["/admin"]', droplet: "app.example.com" },
    ]);
  });

  describe("a CI token in ssh without /healthcheck/", () => {
    const ci = (web: string[]) => app("[admins, token:ci-prod]", web);

    it("warns when the droplet has a site and web.access has no /healthcheck/", async () => {
      const ds = checkConfig(await config({ "droplets/app.example.com.yaml": ci(["web:", "  access:", '    "/": [staff]']) }));
      expect(pick(ds)).toEqual([{ level: "warning", code: "ci-token-no-healthcheck", file: f("app.example.com"), path: "web.access", droplet: "app.example.com" }]);
      expect(ds[0]!.message).toContain("token:ci-prod");
      expect(ds[0]!.message).toMatch(/Add "\/healthcheck\/?": \[everyone\]/);
    });

    it("is silent without a site, with /healthcheck/ in web.access, and for a token not named ci-*", async () => {
      expect(checkConfig(await config({ "droplets/app.example.com.yaml": ci([]) }))).toEqual([]);
      expect(checkConfig(await config({ "droplets/app.example.com.yaml": ci(["web:", "  access:", '    "/": [staff]', "    /healthcheck/: [everyone]"]) }))).toEqual([]);
      // Compared as Access does: without case or a trailing slash.
      expect(checkConfig(await config({ "droplets/app.example.com.yaml": ci(["web:", "  access:", '    "/": [staff]', "    /HealthCheck: [everyone]"]) }))).toEqual([]);
      expect(checkConfig(await config({ "droplets/app.example.com.yaml": app("[admins, token:etl]", ["web:", "  access:", '    "/": [staff]']) }))).toEqual([]);
    });
  });

  describe("an open path under one that answers 404 on the extra hostnames", () => {
    const open = (hostnames: string, root: string) =>
      app("[admins]", ["web:", ...(hostnames ? [`  hostnames: [${hostnames}]`] : []), "  access:", `    "/": [${root}]`, "    /admin: [staff]", "    /admin/hook: [everyone]", "    /admin/api: [token:uptime]", "    /blog: [everyone]"]);

    it("warns on each such path of a public site with extra hostnames", async () => {
      const ds = checkConfig(await config({ "droplets/app.example.com.yaml": open("app.example.net", "everyone") }));
      expect(pick(ds)).toEqual([
        { level: "warning", code: "web-access-under-404", file: f("app.example.com"), path: 'web.access["/admin/hook"]', droplet: "app.example.com" },
        { level: "warning", code: "web-access-under-404", file: f("app.example.com"), path: 'web.access["/admin/api"]', droplet: "app.example.com" },
      ]);
      expect(ds[0]!.message).toContain("/admin/hook is under /admin, which needs a login and so answers 404 on the extra hostnames (app.example.net)");
    });

    it("is silent with no extra hostnames, or when the root needs a login", async () => {
      expect(checkConfig(await config({ "droplets/app.example.com.yaml": open("", "everyone") }))).toEqual([]);
      expect(checkConfig(await config({ "droplets/app.example.com.yaml": open("app.example.net", "staff") }))).toEqual([]);
    });
  });
});

describe("allow.tunnel who-lists (decision 38)", () => {
  const ACCOUNT = "account.yaml";
  const tunnel = (entry: string[]) => ["name: app.example.com", "repo: https://github.com/example-org/app", "env: prod", "ssh: [admins]", "allow:", "  tunnel:", ...entry].join("\n");
  const people = (who: string) => tunnel(["    - port: 8443/tcp", `      who: ${who}`]);
  const loadErrors = async (text: string) =>
    loadInfraFiles(await exampleWith({ "droplets/app.example.com.yaml": text })).diagnostics.filter((d) => d.level === "error");

  it("accepts staff, groups and emails of the domain without a route, and a service token with one", async () => {
    expect(checkConfig(await config({ "droplets/app.example.com.yaml": people("[staff, admins, dev@example.com]") }))).toEqual([]);
    const both = tunnel(["    - route: app-etl.example.com", "      port: 8443/tcp", "      who: [service-token:etl, admins]"]);
    expect(checkConfig(await config({ "droplets/app.example.com.yaml": both }))).toEqual([]);
  });

  it("requires route with a service token (schema) and refuses it without one (unused)", async () => {
    const missing = await loadErrors(tunnel(["    - port: 8443/tcp", "      who: [staff, service-token:etl]"]));
    expect(missing).toEqual([expect.objectContaining({ code: "schema", path: "allow.tunnel[0]", message: expect.stringContaining("route is required when who has a service-token") })]);
    const unused = await loadErrors(tunnel(["    - route: app-x.example.com", "      port: 8443/tcp", "      who: [staff]"]));
    expect(unused).toEqual([expect.objectContaining({ code: "route-unused", path: "allow.tunnel[0].route", message: expect.stringContaining("is unused") })]);
  });

  it("refuses everyone, ip: (allow.ip) and token: (service-token:) with what to write instead", async () => {
    for (const [who, text] of [
      ["everyone", "can't reach a private port"],
      ["ip:192.0.2.1", "allow.ip"],
      ["token:etl", "service-token:etl"],
    ] as const) {
      const ds = await loadErrors(people(`[${who}]`));
      expect(ds).toEqual([expect.objectContaining({ path: "allow.tunnel[0].who[0]", message: expect.stringContaining(text) })]);
    }
  });

  it("refuses an unknown group, an email outside the domain and an external person (no WARP enrollment)", async () => {
    const text = (await exampleWith({}))[ACCOUNT]!;
    const acct = `${text.trimEnd()}\nexternal_people: [seo@example.org]\n`;
    const ds = checkConfig(await config({ [ACCOUNT]: acct, "droplets/app.example.com.yaml": people("[nobody, other@example.org, seo@example.org]") }));
    expect(pick(ds)).toEqual([
      { level: "error", code: "unknown-group", file: f("app.example.com"), path: "allow.tunnel[0].who[0]", droplet: "app.example.com" },
      { level: "error", code: "email-domain", file: f("app.example.com"), path: "allow.tunnel[0].who[1]", droplet: "app.example.com" },
      { level: "error", code: "tunnel-external-person", file: f("app.example.com"), path: "allow.tunnel[0].who[2]", droplet: "app.example.com" },
    ]);
    expect(ds[2]!.message).toContain("can enroll it");
  });
});
