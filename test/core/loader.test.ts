import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Diagnostic } from "../../src/core/diagnostics.js";
import { dropletFromData, loadInfraDir, loadInfraFiles, readInfraDir } from "../../src/core/loader.js";
import { EXAMPLE_DIR, exampleFiles, exampleWith, tempDir } from "../helpers.js";

const D = (name: string) => `droplets/${name}.yaml`;

async function loadWith(changes: Record<string, string | null>) {
  return loadInfraFiles(await exampleWith(changes));
}

function only(ds: Diagnostic[]): Diagnostic {
  const errs = ds.filter((d) => d.level === "error");
  expect(errs, JSON.stringify(errs, null, 2)).toHaveLength(1);
  return errs[0]!;
}

describe("loader: the example checkout", () => {
  it("loads with no diagnostics", async () => {
    const res = await loadInfraDir(EXAMPLE_DIR);
    expect(res.diagnostics).toEqual([]);
    const c = res.config!;
    expect(c.droplets.map((d) => d.file.name)).toEqual([
      "db.example.com",
      "shop.example.com",
      "staging-shop.example.com",
      "tools.example.net",
      "worker-2.example.com",
      "worker.example.com",
    ]);
    expect(Object.keys(c.profiles).sort()).toEqual(["ubuntu-4", "ubuntu-6"]);
    expect(c.profiles["ubuntu-6"]!.userDataText.startsWith("#cloud-config")).toBe(true);
    expect(c.monitoringProfiles).toEqual({});
    expect(c.agentReleases).toEqual({});
    expect(Object.hasOwn(c.account, "monitoring")).toBe(false);
    expect(c.droplets.every(({ file }) => !Object.hasOwn(file, "monitoring"))).toBe(true);
  });

  it("parses and normalises values", async () => {
    const c = loadInfraFiles(await exampleFiles()).config!;
    const shop = c.droplets.find((d) => d.file.name === "shop.example.com")!.file;
    expect(shop.frozen).toBe(false);
    expect(shop.ssh).toEqual(["admins", "shop-team", "token:ci-prod"]);
    // web.access in file order, who-lists as written (desired.ts parses them).
    expect(shop.web!.access.map((r) => r.path)).toEqual(["/", "/admin", "/internal", "/webhooks/payments", "/api/partner", "/api/jobs", "/healthcheck/"]);
    expect(shop.web!.access[4]).toEqual({ path: "/api/partner", who: ["ip:198.51.100.0/24", "ip:203.0.113.9", "token:uptime"] });
    expect(shop.allow.droplet[0]!.ports[0]).toMatchObject({ from: 8080, to: 8080, protocol: "tcp" });

    const db = c.droplets.find((d) => d.file.name === "db.example.com")!.file;
    expect(db.frozen).toBe(true);
    expect(db.monitors).toEqual([]);
    expect(db.allow.tunnel[0]!.who).toEqual([{ kind: "service-token", name: "etl" }, { kind: "staff" }]);
    expect(db.allow.ip[0]!.from).toBe("192.0.2.10/32");

    const w2 = c.droplets.find((d) => d.file.name === "worker-2.example.com")!.file;
    expect(w2.swarm).toEqual({ cluster: "jobs", role: "worker", encrypted_overlay: false });
    expect(w2.allow.droplet).toEqual([]);
  });

  it("github.snapshot_branch defaults to snapshot", async () => {
    const files = await exampleFiles();
    const acc = files["account.yaml"]!.replace(/  snapshot_branch.*\n/, "");
    expect(acc).not.toContain("snapshot_branch");
    const c = loadInfraFiles({ ...files, "account.yaml": acc }).config!;
    expect(c.account.github.snapshot_branch).toBe("snapshot");
  });

  it("github.snapshot_branch is read when set", async () => {
    const files = await exampleFiles();
    const acc = files["account.yaml"]!.replace(/  snapshot_branch:.*\n/, "  snapshot_branch: ui-snapshot\n");
    const c = loadInfraFiles({ ...files, "account.yaml": acc }).config!;
    expect(c.account.github.snapshot_branch).toBe("ui-snapshot");
  });

  it("github.snapshot_branch may not be main, master or the ssh config branch, in any case or as a ref", async () => {
    const files = await exampleFiles();
    const values = ["main", "master", "ssh-config", "refs/heads/main", "heads/main", "Main", "MASTER", "refs/heads/ssh-config", "SSH-CONFIG", "refs/heads/snapshot", "Heads/snapshot", "REFS/x"];
    for (const value of values) {
      const acc = files["account.yaml"]!.replace(/  snapshot_branch:.*\n/, `  snapshot_branch: ${value}\n`);
      const res = loadInfraFiles({ ...files, "account.yaml": acc });
      expect(res.config, value).toBeUndefined();
      expect(only(res.diagnostics), value).toMatchObject({ code: "snapshot-branch", file: "account.yaml", path: "github.snapshot_branch" });
    }
  });

  it("github.snapshot_branch is compared with a custom ssh_config_branch without case", async () => {
    const files = await exampleFiles();
    const acc = files["account.yaml"]!.replace(/  ssh_config_branch:.*\n/, "  ssh_config_branch: Team-SSH\n").replace(/  snapshot_branch:.*\n/, "  snapshot_branch: team-ssh\n");
    const res = loadInfraFiles({ ...files, "account.yaml": acc });
    expect(res.config).toBeUndefined();
    expect(only(res.diagnostics)).toMatchObject({ code: "snapshot-branch", path: "github.snapshot_branch" });
  });

  it("applies account defaults", async () => {
    const files = await exampleFiles();
    const acc = files["account.yaml"]!.replace(/  guards:\n(?:    .*\n)+/, "").replace(/  ssh_config_branch.*\n  ssh_config_file.*\n  snapshot_branch.*\n/, "").replace("  user: ubuntu\n", "");
    const c = loadInfraFiles({ ...files, "account.yaml": acc }).config!;
    expect(c.account.cloudflare.guards).toEqual({ max_deletes: 20, max_delete_fraction: 0.3, max_tunnel_deletes: 5, allow_emptying_tunnels: false, max_worker_deletes: 5 });
    expect(c.account.github).toEqual({ infra_repo: "example-org/infra", ssh_config_branch: "ssh-config", ssh_config_file: "ssh_config", snapshot_branch: "snapshot" });
    expect(c.account.ssh_config.user).toBe("ubuntu");
  });
});

describe("loader: droplet files", () => {
  it("requires name to equal the file name, with file, path and line", async () => {
    const res = await loadWith({ [D("shop.example.com")]: "env: prod\nname: shop2.example.com\nssh: [admins]\n" });
    expect(res.config).toBeUndefined();
    expect(only(res.diagnostics)).toMatchObject({ code: "file-name", file: D("shop.example.com"), path: "name", line: 2 });
  });

  it("names unknown keys with their path and line", async () => {
    const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nweb:\n  access:\n    /: [staff]\n  colour: blue\nssh: [admins]\n" });
    expect(only(res.diagnostics)).toMatchObject({ code: "schema", path: "web.colour", line: 5, message: 'unknown key "colour"' });
  });

  it("explains enum errors with the allowed values", async () => {
    const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nenv: production\n" });
    expect(only(res.diagnostics)).toMatchObject({ path: "env", message: 'must be one of: "prod", "staging", "internal"' });
  });

  it("rejects a name that is not a lowercase domain", async () => {
    const res = await loadWith({ [D("x.example.com")]: "name: X.example.com\nssh: [admins]\n" });
    const errs = res.diagnostics.filter((d) => d.level === "error");
    expect(errs.some((d) => d.path === "name" && d.message.includes("lowercase domain"))).toBe(true);
  });

  it("requires env with a profile", async () => {
    const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nprofile: ubuntu-4\n" });
    expect(only(res.diagnostics).message).toContain("env is required when a profile is set");
  });

  it("rejects the removed deploy key (CI is a token:<name> in ssh)", async () => {
    const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nenv: prod\ndeploy: true\n" });
    expect(only(res.diagnostics)).toMatchObject({ code: "schema", path: "deploy", line: 4, message: 'unknown key "deploy"' });
  });

  it("accepts staff and token:<name> in ssh, and reports an entry that doesn't parse", async () => {
    let res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [staff, token:ci-prod, admins, someone@example.com]\n" });
    expect(res.diagnostics).toEqual([]);
    expect(res.config!.droplets.find((d) => d.file.name === "x.example.com")!.file.ssh).toEqual(["staff", "token:ci-prod", "admins", "someone@example.com"]);
    res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins, ip:999.1.1.1]\n" });
    expect(only(res.diagnostics)).toMatchObject({ code: "invalid", path: "ssh[1]", line: 2, message: expect.stringContaining("IP address or CIDR") });
  });

  it("accepts a minimal adopted droplet", async () => {
    const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\n" });
    expect(res.diagnostics).toEqual([]);
    const x = res.config!.droplets.find((d) => d.file.name === "x.example.com")!.file;
    expect(x).toEqual({ name: "x.example.com", frozen: false, ssh: ["admins"], allow: { droplet: [], tunnel: [], ip: [] } });
  });

  it("rejects ports without protocol and reversed ranges", async () => {
    let res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nallow:\n  droplet:\n    - from: shop.example.com\n      ports: [8443]\nssh: [admins]\n" });
    expect(only(res.diagnostics)).toMatchObject({ path: "allow.droplet[0].ports[0]", line: 5 });
    res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nallow:\n  ip:\n    - from: 192.0.2.1\n      ports: [9001-9000/tcp]\nssh: [admins]\n" });
    expect(only(res.diagnostics)).toMatchObject({ path: "allow.ip[0].ports[0]", message: expect.stringContaining("range end") });
  });

  it("rejects a tunnel route with a port range or a bad who", async () => {
    let res = await loadWith({
      [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nallow:\n  tunnel:\n    - port: 80-81/tcp\n      who: [staff]\n",
    });
    expect(only(res.diagnostics)).toMatchObject({ path: "allow.tunnel[0].port", message: expect.stringContaining("one port") });
    res = await loadWith({
      [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nallow:\n  tunnel:\n    - port: 80/tcp\n      who: [everyone]\n",
    });
    expect(only(res.diagnostics)).toMatchObject({ path: "allow.tunnel[0].who[0]", message: expect.stringContaining("can't reach a private port") });
  });

  it("rejects invalid addresses", async () => {
    const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nallow:\n  ip:\n    - from: 300.0.113.1\n      ports: [22/tcp]\n" });
    expect(only(res.diagnostics)).toMatchObject({ path: "allow.ip[0].from", message: expect.stringContaining("IP address or CIDR") });
  });

  it("rejects a droplet listing itself as a caller", async () => {
    const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nallow:\n  droplet:\n    - from: x.example.com\n      ports: [22/tcp]\n" });
    expect(only(res.diagnostics).path).toBe("allow.droplet[0].from");
  });

  describe("owners and health (decisions 25, 26)", () => {
    it("loads owners as written, in file order", async () => {
      const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nowners: [shop-team, Tools-Owner@example.com]\nmonitors: []\n" });
      expect(res.diagnostics).toEqual([]);
      const x = res.config!.droplets.find((d) => d.file.name === "x.example.com")!.file;
      expect(x.owners).toEqual(["shop-team", "Tools-Owner@example.com"]);
    });

    it("rejects an empty owners list and an entry that doesn't parse", async () => {
      let res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nowners: []\n" });
      expect(only(res.diagnostics)).toMatchObject({ code: "schema", path: "owners", message: expect.stringContaining("owners must list at least one") });
      res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nowners: [admins, ip:999.1.1.1]\n" });
      expect(only(res.diagnostics)).toMatchObject({ code: "invalid", path: "owners[1]", line: 3 });
    });

    it("parses health http: <port><path> and tcp: <port>", async () => {
      let res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nhealth:\n  http: 8080/healthz\n" });
      expect(res.diagnostics).toEqual([]);
      const get = () => res.config!.droplets.find((d) => d.file.name === "x.example.com")!.file;
      expect(get().health).toEqual({ type: "http", port: 8080, path: "/healthz", raw: "8080/healthz" });
      res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nhealth:\n  http: 9000/\n" });
      expect(get().health).toEqual({ type: "http", port: 9000, path: "/", raw: "9000/" });
      res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nhealth: { tcp: 5432 }\n" });
      expect(get().health).toEqual({ type: "tcp", port: 5432, raw: "5432" });
    });

    it.each([
      ["health: {}\n", "health", "exactly one of"],
      ["health: { http: 8080/healthz, tcp: 5432 }\n", "health", "exactly one of"],
      ["health: { http: /healthz }\n", "health.http", "is not valid"],
      ["health: { tcp: 70000 }\n", "health.tcp", ""],
      ["health: { udp: 53 }\n", "health.udp", "unknown key"],
    ])("rejects %j", async (body, path, msg) => {
      const res = await loadWith({ [D("x.example.com")]: `name: x.example.com\nssh: [admins]\n${body}` });
      expect(res.config).toBeUndefined();
      expect(res.diagnostics.filter((d) => d.level === "error")).toContainEqual(expect.objectContaining({ code: "schema", path, message: expect.stringContaining(msg) }));
    });

    it("rejects an http health port outside 1-65535", async () => {
      const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nhealth:\n  http: 99999/healthz\n" });
      expect(only(res.diagnostics)).toMatchObject({ code: "invalid", path: "health.http", line: 4, message: expect.stringContaining("1-65535") });
    });

    it("rejects health on a droplet with web (a site is monitored through its hostnames)", async () => {
      const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nweb:\n  access:\n    /: [staff]\nhealth: { tcp: 22 }\n" });
      expect(only(res.diagnostics)).toMatchObject({ code: "health-with-web", path: "health", line: 6 });
    });
  });

  describe("web", () => {
    const web = (body: string) => ({ [D("x.example.com")]: `name: x.example.com\nssh: [admins]\nweb:\n${body}` });

    const ACCESS = "  access:\n    /: [staff]\n";

    it("loads web.access in file order, who-lists as written", async () => {
      const res = await loadWith(web("  access:\n    /: [everyone]\n    /Admin: [staff, admins]\n    /hook: [ip:192.0.2.1, token:uptime]\n"));
      expect(res.diagnostics).toEqual([]);
      const x = res.config!.droplets.find((d) => d.file.name === "x.example.com")!.file;
      expect(x.web).toEqual({
        hostnames: [],
        access: [
          { path: "/", who: ["everyone"] },
          { path: "/Admin", who: ["staff", "admins"] },
          { path: "/hook", who: ["ip:192.0.2.1", "token:uptime"] },
        ],
        health_accept_app_404: false,
      });
    });

    it('requires "/" in web.access', async () => {
      const res = await loadWith(web("  access:\n    /admin: [staff]\n"));
      expect(only(res.diagnostics)).toMatchObject({ code: "web-access-root", file: D("x.example.com"), path: "web.access", line: 5 });
      expect(only(res.diagnostics).message).toContain('web.access needs "/"');
    });

    it("rejects the same path twice once lowercased and stripped of a trailing slash", async () => {
      const res = await loadWith(web("  access:\n    /: [staff]\n    /Admin: [staff]\n    /admin/: [admins]\n"));
      expect(only(res.diagnostics)).toMatchObject({ code: "web-access-duplicate", path: 'web.access["/admin/"]', line: 7 });
      expect(only(res.diagnostics).message).toContain('"/admin/" is the same path as "/Admin"');
    });

    it.each([
      ["/admin/*", "wildcards"],
      ["/caf%C3%A9", "percent-encoded"],
      ["/a//b", "empty segment"],
    ])("rejects %s in a web.access path (%s)", async (path, why) => {
      const res = await loadWith(web(`  access:\n    /: [staff]\n    ${path}: [staff]\n`));
      expect(only(res.diagnostics)).toMatchObject({ code: "web-access-path", path: `web.access[${JSON.stringify(path)}]` });
      expect(only(res.diagnostics).message).toContain(why);
    });

    it("rejects a who-list entry that doesn't parse, at its place in web.access", async () => {
      const res = await loadWith(web("  access:\n    /: [staff]\n    /hook: [token:uptime, ip:999.1.1.1]\n"));
      expect(only(res.diagnostics)).toMatchObject({ code: "invalid", path: 'web.access["/hook"][1]', line: 6, message: expect.stringContaining("IP address or CIDR") });
    });

    it("rejects the removed keys exposure, protected_paths and exceptions", async () => {
      const res = await loadWith(web(`${ACCESS}  exposure: staff\n  protected_paths: [/admin]\n  exceptions: []\n`));
      expect(res.diagnostics.filter((d) => d.level === "error").map((d) => [d.code, d.path])).toEqual([
        ["schema", "web.exposure"],
        ["schema", "web.protected_paths"],
        ["schema", "web.exceptions"],
      ]);
    });

    it("rejects generated prefixes and the droplet's own name as extra hostnames", async () => {
      const res = await loadWith(web(`${ACCESS}  hostnames: [ssh-x.example.com, x.example.com]\n`));
      const errs = res.diagnostics.filter((d) => d.level === "error").map((d) => d.path);
      expect(errs).toEqual(["web.hostnames[0]", "web.hostnames[1]"]);
    });

    it("rejects an origin with a path and a health path that isn't a path", async () => {
      let res = await loadWith(web(`${ACCESS}  origin: http://{ip}:80/app\n`));
      expect(only(res.diagnostics).path).toBe("web.origin");
      res = await loadWith(web(`${ACCESS}  health_path: healthcheck\n`));
      expect(only(res.diagnostics)).toMatchObject({ path: "web.health_path", message: expect.stringContaining("health_path must be") });
    });

    it("rejects monitors for hostnames the droplet doesn't serve, and monitors without web", async () => {
      let res = await loadWith(web(`${ACCESS}monitors:\n  - hostname: other.example.com\n`));
      expect(only(res.diagnostics).path).toBe("monitors[0].hostname");
      res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\nmonitors:\n  - hostname: x.example.com\n" });
      expect(only(res.diagnostics).message).toContain("need a web section");
    });
  });

  describe("YAML", () => {
    it.each([
      ["YAML 1.1 implicit", "%YAML 1.1\n---\nname: x.example.com\n<<: { ssh: [staff] }\n"],
      ["explicit tag", "name: x.example.com\n!!merge <<: { ssh: [staff] }\n"],
    ])("keeps the %s merge for a legacy-only droplet", async (_kind, text) => {
      const res = await loadWith({ [D("x.example.com")]: text });
      expect(res.diagnostics).toEqual([]);
      expect(res.config?.droplets.find(({ source }) => source === D("x.example.com"))?.file).toMatchObject({ ssh: ["staff"] });
    });

    it.each([
      ["YAML 1.1 merge", "%YAML 1.1\n---\nname: x.example.com\n<<: { ssh: [staff] }\ndescription: monitoring\n"],
      ["explicit merge", "name: x.example.com\n!!merge <<: { ssh: [staff] }\ndescription: monitoring\n"],
      ["unknown tag", "name: x.example.com\nssh: [staff]\ndescription: !label monitoring\n"],
      ["merged sequence key", "name: x.example.com\n!!merge <<: { [ssh]: [staff], description: monitoring }\n"],
      ["shared merge sequence", "%YAML 1.1\n---\nname: x.example.com\n<<: [{ <<: &s [{ ssh: [staff] }] }, { <<: *s, description: monitoring }]\n"],
    ])("does not opt in via a description with a legacy %s", async (_kind, text) => {
      const res = await loadWith({ [D("x.example.com")]: text });
      expect(res.diagnostics).toEqual([]);
      const file = res.config!.droplets.find(({ source }) => source === D("x.example.com"))!.file;
      expect(file).toMatchObject({ ssh: ["staff"], description: "monitoring" });
      expect(file).not.toHaveProperty("monitoring");
    });

    it.each([
      "[monitoring]: django\n!!merge <<: { description: legacy }\n",
      "!!merge <<: { [monitoring, other]: django }\n",
      "description: &k !!binary bW9uaXRvcmluZw==\n*k : django\n",
    ])("does not treat a key that converts to a different name as monitoring: %s", async (body) => {
      // Conversion should report the unresolved alias, not a monitoring-only tag error.
      const res = await loadWith({ [D("x.example.com")]: `name: x.example.com\nssh: *missing\n${body}` });
      expect(only(res.diagnostics)).toMatchObject({ code: "yaml", message: expect.stringContaining("Unresolved alias") });
    });

    it("reports a merge source that merges itself instead of following it forever", async () => {
      const res = await loadWith({ [D("x.example.com")]: "%YAML 1.1\n---\nname: x.example.com\nssh: [staff]\n<<: &loop { <<: *loop }\n" });
      expect(res.config).toBeUndefined();
      expect(only(res.diagnostics)).toMatchObject({ code: "yaml", file: D("x.example.com") });
    });

    it("reports a legacy merge chain deeper than the stack instead of throwing", async () => {
      const chain = Array.from({ length: 10_000 }, (_, i) => `- &a${i + 1} {<<: *a${i}}\n`).join("");
      const res = await loadWith({ [D("x.example.com")]: `%YAML 1.1\n---\nname: x.example.com\nssh: [staff]\nchain:\n- &a0 { description: legacy }\n${chain}<<: *a10000\n` });
      expect(res.config).toBeUndefined();
      expect(only(res.diagnostics)).toMatchObject({ code: "yaml", file: D("x.example.com") });
    });

    it("reaches conversion's alias limit for a heavily shared merge sequence", async () => {
      // Fits under 256 KiB, but rescanning the sequence for every source takes 360 million steps.
      const sequence = Array(30_000).fill("*m").join(", ");
      const sources = Array(12_000).fill("{<<: *s}").join(", ");
      const text = `%YAML 1.1\n---\nname: x.example.com\nssh: [staff]\nm: &m { description: legacy }\ns: &s [${sequence}]\n<<: [${sources}]\n`;
      const files = await exampleWith({ [D("x.example.com")]: text });
      const started = performance.now();
      const res = loadInfraFiles(files);
      const elapsed = performance.now() - started;
      expect(only(res.diagnostics)).toMatchObject({ code: "yaml", file: D("x.example.com"), message: expect.stringContaining("Excessive alias count") });
      // ~0.2 s when each source is read once; the quadratic walk took ~80 s. Kept under Vitest's 5 s timeout.
      expect(elapsed).toBeLessThan(4000);
    });

    it("rejects duplicate keys with the line", async () => {
      const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nenv: prod\nenv: staging\nssh: [admins]\n" });
      expect(only(res.diagnostics)).toMatchObject({ code: "yaml", file: D("x.example.com"), line: 3 });
    });
    it("rejects several documents in one file", async () => {
      const res = await loadWith({ [D("x.example.com")]: "name: x.example.com\nssh: [admins]\n---\nname: y.example.com\n" });
      expect(only(res.diagnostics)).toMatchObject({ code: "yaml", message: expect.stringContaining("2 YAML documents") });
    });
    it("rejects an empty file and a non-object", async () => {
      let res = await loadWith({ [D("x.example.com")]: "" });
      expect(only(res.diagnostics).file).toBe(D("x.example.com"));
      res = await loadWith({ [D("x.example.com")]: "- a\n- b\n" });
      expect(only(res.diagnostics)).toMatchObject({ code: "schema", message: "must be object" });
    });
  });

  describe("layout", () => {
    it.each([
      ["droplets/x.example.com.yml"],
      ["droplets/X.example.com.yaml"],
      ["droplets/sub/x.example.com.yaml"],
      ["profiles/ubuntu-8.yml"],
    ])("rejects %s", async (path) => {
      const res = await loadWith({ [path]: "name: x.example.com\nssh: [admins]\n" });
      expect(only(res.diagnostics)).toMatchObject({ code: "layout", file: path });
    });
    it("ignores README.md and .gitkeep in data folders, and anything outside them", async () => {
      const res = await loadWith({ "droplets/README.md": "# hi", "droplets/.gitkeep": "", "README.md": "# repo", "notes/x.txt": "x" });
      expect(res.diagnostics).toEqual([]);
    });
    it("requires account.yaml", async () => {
      const res = await loadWith({ "account.yaml": null });
      expect(only(res.diagnostics)).toMatchObject({ file: "account.yaml", message: "missing" });
    });
  });
});

describe("loader: opt-in firewall and tunnel connector", () => {
  const W = "droplets/worker.example.com.yaml";
  const worker = async (extra: string) => {
    const files = await exampleFiles();
    const res = loadInfraFiles({ ...files, [W]: files[W]! + extra });
    return { res, file: res.config?.droplets.find((d) => d.file.name === "worker.example.com")?.file };
  };

  it("keeps firewall and tunnel as written", async () => {
    const { res, file } = await worker("firewall: enforce\ntunnel: nyc1\n");
    expect(res.diagnostics).toEqual([]);
    expect(file!.firewall).toBe("enforce");
    expect(file!.tunnel).toBe("nyc1");
  });

  it("leaves both keys out when the file has neither", async () => {
    const c = loadInfraFiles(await exampleFiles()).config!;
    for (const d of c.droplets) {
      expect("firewall" in d.file, d.file.name).toBe(false);
      expect("tunnel" in d.file, d.file.name).toBe(false);
    }
  });

  it("refuses the old object form, droplet_id included", async () => {
    const { res } = await worker("firewall:\n  mode: enforce\n  droplet_id: 123456\n");
    expect(res.config).toBeUndefined();
    expect(only(res.diagnostics)).toMatchObject({ code: "schema", file: W, path: "firewall" });
  });

  it("refuses a firewall other than enforce, and a tunnel that isn't a region slug", async () => {
    let r = await worker("firewall: report\n");
    expect(only(r.res.diagnostics)).toMatchObject({ code: "schema", path: "firewall" });
    r = await worker("firewall:\n");
    expect(only(r.res.diagnostics)).toMatchObject({ code: "schema", path: "firewall" });
    r = await worker("tunnel: NYC1\n");
    expect(only(r.res.diagnostics)).toMatchObject({ code: "schema", path: "tunnel" });
  });

  it("dropletFromData keeps both keys too", () => {
    const { file, diagnostics } = dropletFromData({
      name: "x.example.com",
      ssh: ["admins"],
      firewall: "enforce",
      tunnel: "blr1",
    });
    expect(diagnostics).toEqual([]);
    expect(file!.firewall).toBe("enforce");
    expect(file!.tunnel).toBe("blr1");
  });
});

describe("loader: profiles", () => {
  it("requires the user_data file to exist and be cloud-config", async () => {
    let res = await loadWith({ "profiles/user-data/ubuntu.cloud-init": null });
    const errs = res.diagnostics.filter((d) => d.level === "error");
    expect(errs.map((d) => d.file).sort()).toEqual(["profiles/ubuntu-4.yaml", "profiles/ubuntu-6.yaml"]);
    res = await loadWith({ "profiles/user-data/ubuntu.cloud-init": "#!/bin/sh\necho hi\n" });
    expect(res.diagnostics.filter((d) => d.level === "error")[0]!.message).toContain("#cloud-config");
  });
  it("requires name to equal the file name", async () => {
    const res = await loadWith({ "profiles/ubuntu-4.yaml": "name: ubuntu-5\nsize: s-1vcpu-1gb\nimage: ubuntu-26-04-x64\nuser_data: ubuntu.cloud-init\n" });
    expect(only(res.diagnostics)).toMatchObject({ code: "file-name", file: "profiles/ubuntu-4.yaml", path: "name" });
  });
  it("warns about unused user-data files", async () => {
    const res = await loadWith({ "profiles/user-data/old.cloud-init": "#cloud-config\n" });
    expect(res.config).toBeDefined();
    expect(res.diagnostics).toEqual([expect.objectContaining({ level: "warning", code: "unused-user-data" })]);
  });
});

describe("loader: account.yaml", () => {
  it("does not opt in via a merged group named monitoring", async () => {
    const files = await exampleFiles();
    const acc = files["account.yaml"]!.replace("groups:\n", "groups:\n  !!merge <<: { monitoring: [ops@example.com] }\n");
    const res = loadInfraFiles({ ...files, "account.yaml": acc });
    expect(res.diagnostics).toEqual([]);
    expect(res.config!.account.groups.monitoring).toEqual(["ops@example.com"]);
    expect(res.config!.account).not.toHaveProperty("monitoring");
  });

  it("requires every env region to have a tunnel", async () => {
    const files = await exampleFiles();
    const acc = files["account.yaml"]!.replace("staging: blr1", "staging: sfo3");
    const res = loadInfraFiles({ ...files, "account.yaml": acc });
    expect(only(res.diagnostics)).toMatchObject({ code: "region-without-tunnel", path: "digitalocean.regions.staging" });
  });
  it("lowercases group emails, keeping file order", async () => {
    const files = await exampleFiles();
    const acc = files["account.yaml"]!.replace(
      "  shop-team:\n    - dev@example.com",
      "  shop-team:\n    - Zed@example.com\n    - dev@example.com",
    );
    const c = loadInfraFiles({ ...files, "account.yaml": acc }).config!;
    expect(c.account.email_domain).toBe("example.com");
    expect(c.account.groups).toEqual({ admins: ["admin@example.com", "ops@example.com"], "shop-team": ["zed@example.com", "dev@example.com"] });
  });
  it("rejects the old key names and a group named staff or everyone", async () => {
    const files = await exampleFiles();
    let res = loadInfraFiles({ ...files, "account.yaml": files["account.yaml"]!.replace("email_domain:", "ssh_email_domain:").replace("groups:", "ssh_groups:") });
    expect(res.diagnostics.map((d) => [d.code, d.path])).toEqual(
      expect.arrayContaining([
        ["schema", "ssh_email_domain"],
        ["schema", "ssh_groups"],
      ]),
    );
    for (const name of ["staff", "everyone"]) {
      res = loadInfraFiles({ ...files, "account.yaml": files["account.yaml"]!.replace("  shop-team:", `  ${name}:`) });
      expect(res.config, name).toBeUndefined();
      expect(res.diagnostics, name).toContainEqual(
        expect.objectContaining({ code: "schema", file: "account.yaml", path: "groups", message: expect.stringContaining("not staff or everyone") }),
      );
    }
  });
  it("oneuptime: requires mode and team_id, takes probes by region, and rejects the old on_call_policy_ids", async () => {
    const files = await exampleFiles();
    const section = (body: string) => files["account.yaml"]!.replace(/\noneuptime:\n(  .*\n)+/, `\noneuptime:\n${body}`);
    const url = "  url: https://status.example.com\n  project_id: 00000000-0000-4000-8000-000000000201\n";
    let res = loadInfraFiles({ ...files, "account.yaml": section(url) });
    expect(res.diagnostics.map((d) => [d.path, d.message])).toEqual([
      ["oneuptime", 'missing required key "mode"'],
      ["oneuptime", 'missing required key "team_id"'],
    ]);
    res = loadInfraFiles({
      ...files,
      "account.yaml": section(`${url}  mode: observe\n  team_id: 00000000-0000-4000-8000-000000000203\n  on_call_policy_ids: [00000000-0000-4000-8000-000000000202]\n`),
    });
    expect(only(res.diagnostics)).toMatchObject({ path: "oneuptime.on_call_policy_ids", message: 'unknown key "on_call_policy_ids"' });
    res = loadInfraFiles({ ...files, "account.yaml": section(`${url}  mode: watch\n  team_id: 00000000-0000-4000-8000-000000000203\n`) });
    expect(only(res.diagnostics)).toMatchObject({ path: "oneuptime.mode", message: 'must be one of: "observe", "apply"' });
    res = loadInfraFiles({ ...files, "account.yaml": section(`${url}  mode: apply\n  team_id: 00000000-0000-4000-8000-000000000203\n`) });
    expect(res.diagnostics).toEqual([]);
    expect(res.config!.account.oneuptime).toEqual({
      url: "https://status.example.com",
      project_id: "00000000-0000-4000-8000-000000000201",
      mode: "apply",
      team_id: "00000000-0000-4000-8000-000000000203",
      probes: {},
    });
    res = loadInfraFiles({ ...files, "account.yaml": section(`${url}  mode: apply\n  team_id: 00000000-0000-4000-8000-000000000203\n  probes:\n    nyc1: not-a-uuid\n`) });
    expect(only(res.diagnostics)).toMatchObject({ path: "oneuptime.probes.nyc1" });
  });
  it("rejects malformed ids", async () => {
    const files = await exampleFiles();
    const acc = files["account.yaml"]!.replace("staff_policy_id: 00000000-0000-4000-8000-000000000010", "staff_policy_id: staff");
    const res = loadInfraFiles({ ...files, "account.yaml": acc });
    expect(only(res.diagnostics)).toMatchObject({ file: "account.yaml", path: "cloudflare.staff_policy_id", message: expect.stringContaining("UUID") });
  });
});

describe("readInfraDir", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("never follows symlinks", async () => {
    const t = await tempDir();
    cleanup = t.cleanup;
    await mkdir(join(t.dir, "droplets"));
    await writeFile(join(t.dir, "account.yaml"), "x: 1\n");
    await writeFile(join(t.dir, "outside.txt"), "not data\n");
    await symlink(join(t.dir, "outside.txt"), join(t.dir, "droplets", "x.example.com.yaml"));
    const { files, diagnostics } = await readInfraDir(t.dir);
    expect(files["droplets/x.example.com.yaml"]).toBeUndefined();
    expect(diagnostics).toEqual([expect.objectContaining({ code: "layout", file: "droplets/x.example.com.yaml", message: expect.stringContaining("symlink") })]);
  });

  it("reports a missing droplets folder", async () => {
    const t = await tempDir();
    cleanup = t.cleanup;
    await writeFile(join(t.dir, "account.yaml"), "x: 1\n");
    const { diagnostics } = await readInfraDir(t.dir);
    expect(diagnostics).toEqual([expect.objectContaining({ file: "droplets", message: "missing" })]);
  });
});
