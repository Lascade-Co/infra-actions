import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { readSchema, validate } from "../../src/core/schema.js";
import { exampleFiles } from "../helpers.js";

describe("schemas", () => {
  it("every example file is valid against its schema", async () => {
    const files = await exampleFiles();
    let n = 0;
    for (const [path, text] of Object.entries(files)) {
      const kind = path === "account.yaml" ? "account" : path.startsWith("droplets/") ? "droplet" : /^profiles\/[^/]+\.yaml$/.test(path) ? "profile" : path.startsWith("workers/") ? "worker" : path.startsWith("monitoring/") ? "monitoring" : undefined;
      if (!kind) continue;
      expect(validate(kind, parse(text)), path).toEqual([]);
      n++;
    }
    expect(n).toBe(12); // account + 2 profiles + 6 droplets + 2 Workers + 1 monitoring profile
  });

  // The TypeScript model (src/core/model.ts) mirrors the schemas. When a key is added to one,
  // this test fails until the other (and this list) is updated too.
  it("droplet file keys match the TypeScript model", () => {
    const s = readSchema("droplet") as { properties: Record<string, unknown>; definitions: Record<string, { properties?: Record<string, unknown> }> };
    expect(Object.keys(s.properties).sort()).toEqual(
      ["allow", "description", "env", "firewall", "frozen", "monitoring", "name", "owners", "profile", "repo", "ssh", "swarm", "tunnel", "web"].sort(),
    );
    expect(s.definitions.firewall).toMatchObject({ enum: ["enforce"] });
    expect(s.definitions.firewall!.properties).toBeUndefined();
    // health_path and health_accept_app_404 are deprecated: in the schema only (test/core/deprecated-health.test.ts).
    expect(Object.keys(s.definitions.web!.properties!).sort()).toEqual(["access", "health_accept_app_404", "health_path", "hostnames", "login", "origin"].sort());
    expect(Object.keys(s.definitions.allow!.properties!).sort()).toEqual(["droplet", "ip", "tunnel"]);
    expect(Object.keys(s.definitions.swarm!.properties!).sort()).toEqual(["cluster", "encrypted_overlay", "role"]);
  });

  // schema/worker.schema.json copies these from the droplet schema (a schema file can't refer to another).
  it("the Worker schema's copied definitions match the droplet schema's", () => {
    type Node = Record<string, unknown>;
    const droplet = readSchema("droplet") as { definitions: Record<string, Node> & { web: { properties: { access: Node } } } };
    const worker = readSchema("worker") as { definitions: Record<string, Node> };
    const copied = Object.keys(worker.definitions).filter((k) => k in droplet.definitions).sort();
    expect(copied).toEqual(["domain", "path", "repo", "slug", "whoEntry", "whoList"]);
    for (const k of copied) expect(worker.definitions[k], k).toEqual(droplet.definitions[k]);
    // An access key is that domain pattern, optionally after "*.".
    const keys = (worker.definitions.domain!.pattern as string).replace("^", "^(\\*\\.)?");
    const access = (readSchema("worker") as { properties: { access: { propertyNames: { anyOf: Node[] } } } }).properties.access;
    expect(access.propertyNames.anyOf[1]!.pattern).toBe(keys);
    // pathRules is the droplet's web.access with its own wording.
    const rules = ({ description: _d, "x-error": _e, propertyNames, ...rest }: Node) => ({ ...rest, names: (propertyNames as Node).anyOf });
    expect(rules(worker.definitions.pathRules!)).toEqual(rules(droplet.definitions.web.properties.access));
  });

  it("account keys match the TypeScript model", () => {
    const s = readSchema("account") as { properties: Record<string, { properties?: Record<string, unknown> }> };
    expect(Object.keys(s.properties).sort()).toEqual(["cloudflare", "digitalocean", "email_domain", "external_people", "github", "groups", "ip_groups", "monitoring", "oneuptime", "ssh_config", "telegram"]);
    expect(Object.keys(s.properties.cloudflare!.properties!).sort()).toEqual(
      ["account_id", "guards", "login_zones", "protect_worker_previews", "service_tokens", "staff_policy_id", "team_domain", "tunnels", "warp_zones", "zones"].sort(),
    );
    expect(Object.keys(s.properties.oneuptime!.properties!).sort()).toEqual(["mode", "project_id", "team_id", "url"]);
  });

  it("Worker file keys match the TypeScript model", () => {
    const s = readSchema("worker") as { properties: Record<string, unknown> };
    expect(Object.keys(s.properties).sort()).toEqual(["access", "claude_connector", "description", "frozen", "hostname", "hostnames", "monitoring", "name", "owners", "previews", "proxies", "repo", "staging"]);
  });

  it("monitoring profiles, releases and events expose only the v1 data keys", () => {
    const keysOf = (schema: unknown) => Object.keys((schema as { properties: object }).properties).sort();
    const monitoring = readSchema("monitoring");
    const defs = monitoring.definitions as Record<string, unknown>;
    expect(keysOf(monitoring)).toEqual(["checks", "description", "diagnostics", "incident", "name"]);
    expect(keysOf(defs.settings)).toEqual(["checks", "diagnostics", "incident"]);
    expect(keysOf(defs.dropletBlock)).toEqual(["agent", "checks", "diagnostics", "incident", "mode", "profile", "service", "workloads"]);
    expect(keysOf(defs.checks)).toEqual(
      ["agent_silent", "brand_unreachable", "container_restart", "flapping", "http_4xx_spike", "http_5xx", "http_unavailable", "memory_high", "restart_loop", "schedule_removed", "scheduled_job", "worker_crash"],
    );
    expect(keysOf(defs.checksOverride)).toEqual(keysOf(defs.checks));
    expect(keysOf(defs.workerBlock)).toEqual(["checks", "incident", "mode", "profile"]);
    expect(keysOf(defs.scheduledJobCheck)).toEqual(["enabled", "failures", "severity"]);
    expect(keysOf(defs.crashCheck)).toEqual(["enabled", "min_errors", "min_ratio", "severity", "window_minutes"]);
    // One request reads every Worker's crashes, so the window is short in both a file's own settings and a profile.
    for (const def of [defs.crashCheck, defs.crashCheckOverride]) {
      expect((def as { properties: object }).properties).toMatchObject({ window_minutes: { minimum: 1, maximum: 60 } });
    }
    expect(keysOf(defs.diagnostics)).toEqual(["container_logs", "docker_events", "gunicorn_logs", "host_metrics", "local_recording", "traces"]);
    expect(keysOf(defs.traces)).toEqual(["enabled", "slow_request_seconds"]);
    expect(keysOf(defs.localRecording)).toEqual(["enabled", "max_mb"]);
    expect(keysOf(defs.incident)).toEqual(["recovery_minutes"]);
    expect(keysOf(defs.agent)).toEqual(["version"]);
    expect(keysOf(defs.basicCheck)).toEqual(["enabled", "severity"]);
    expect(keysOf(defs.unavailableCheck)).toEqual(["duration_minutes", "enabled", "severity"]);
    expect(keysOf(defs.http5xxCheck)).toEqual(["enabled", "min_errors", "min_ratio", "severity", "window_minutes"]);
    expect(keysOf(defs.restartLoopCheck)).toEqual(["enabled", "restarts", "severity", "window_minutes"]);
    expect(keysOf(defs.agentSilentCheck)).toEqual(["enabled", "minutes", "severity"]);
    expect(keysOf(defs.flappingCheck)).toEqual(["enabled", "failures", "severity", "window_minutes"]);

    const release = readSchema("agent-release") as { properties: { sha256: unknown } };
    expect(keysOf(release)).toEqual(["sha256", "version"]);
    expect(keysOf(release.properties.sha256)).toEqual(["linux-amd64", "linux-arm64"]);

    const event = readSchema("monitoring-event");
    const payloads = event.definitions as Record<string, unknown>;
    expect(keysOf(event)).toEqual(["at", "id", "kind", "node", "payload", "service", "v"]);
    expect(keysOf(payloads.heartbeat)).toEqual(["bootId", "configHash", "features", "recordingBytes", "telemetryDrops", "version"]);
    expect(keysOf(payloads.host)).toEqual(["active", "cpuPct", "exitCode", "memoryPct", "oom", "release", "route", "signal", "taskId", "traceIds", "workload"]);
    expect(keysOf(payloads.edge)).toEqual(["details", "hosts", "minute", "missing", "quality"]);
    expect(keysOf(payloads.edgeHost)).toEqual(["aborted", "app4xx", "blocked", "failed", "name", "notFound", "ok", "rateLimited", "spread", "topRoutes"]);
    expect(keysOf(payloads.tick)).toEqual(["deadline", "generation"]);
  });

  describe.each([
    ["droplet", { name: "x.example.com", env: "prod", ssh: ["admins"] }],
    ["worker", { name: "site-web", owners: ["admins"] }],
  ] as const)("repo of a %s file", (kind, rest) => {
    it("is required", () => {
      expect(validate(kind, rest)).toEqual([expect.objectContaining({ path: "", message: 'missing required key "repo"' })]);
    });
    it.each(["https://github.com/example-org/app", "https://github.com/Example/my.app_2-web", "https://github.com/a/.github"])("takes %s", (repo) => {
      expect(validate(kind, { ...rest, repo })).toEqual([]);
    });
    it.each([
      "", "example-org/app", "github.com/example-org/app", "http://github.com/example-org/app", "https://www.github.com/example-org/app",
      "https://gitlab.com/example-org/app", "https://github.com.example.com/example-org/app", "https://github.com/example-org",
      "https://github.com/example-org/", "https://github.com/example-org/app/", "https://github.com/example-org/app.git",
      "https://github.com/example-org/app/tree/main", "https://github.com/example-org/app?tab=readme", "https://github.com/example-org/app#readme",
      "https://user@github.com/example-org/app", "https://github.com/-org/app", "https://github.com/example-org/..",
      "https://github.com/example-org/app\n", "git@github.com:example-org/app.git",
    ])("refuses %j", (repo) => {
      expect(validate(kind, { ...rest, repo })).toEqual([expect.objectContaining({ path: "repo", message: expect.stringContaining("exactly https://github.com/<owner>/<repo>") })]);
    });
  });

  it("rejects unknown keys at every level", () => {
    expect(validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], tags: ["web-staff"] })).toEqual([
      { segments: ["tags"], path: "tags", message: 'unknown key "tags"' },
    ]);
    expect(validate("profile", { name: "p", size: "s", image: "i", user_data: "u", region: "nyc1" })).toEqual([
      { segments: ["region"], path: "region", message: 'unknown key "region"' },
    ]);
  });

  it("rejects the removed keys deploy, web.exposure and cloudflare.ci_deploy_tokens", () => {
    expect(validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], deploy: true }).map((i) => i.path)).toEqual(["deploy"]);
    expect(validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], web: { exposure: "staff", access: { "/": ["staff"] } } }).map((i) => i.path)).toEqual([
      "web.exposure",
    ]);
    expect(validate("account", { cloudflare: { ci_deploy_tokens: {} } }).map((i) => i.path)).toContain("cloudflare.ci_deploy_tokens");
  });

  it("reports every problem at once, with dotted paths (a key that isn't a plain name is quoted)", () => {
    const issues = validate("droplet", {
      name: "x.example.com",
      repo: "https://github.com/example-org/app",
      ssh: ["admins"],
      env: "dev",
      web: { access: { "/": ["staff"], "/a": [] } },
      allow: { tunnel: [{ route: "r.example.com", port: "22/sctp", who: [] }] },
    });
    expect(issues.map((i) => i.path).sort()).toEqual(['web.access["/a"]', "allow.tunnel[0].port", "allow.tunnel[0].who", "env"].sort());
    expect(issues.find((i) => i.path === 'web.access["/a"]')!.message).toBe("a who-list needs at least one entry, each listed once");
  });

  it("a Worker opts in to monitoring with a profile, mode, checks and incident only", () => {
    const worker = (monitoring: unknown) => validate("worker", { name: "mail-engine", repo: "https://github.com/example-org/app", owners: ["admins"], monitoring });
    expect(worker("worker")).toEqual([]);
    expect(worker({ profile: "worker", mode: "shadow", checks: { scheduled_job: { severity: "critical", failures: 1 } }, incident: { recovery_minutes: 10 } })).toEqual([]);
    expect(worker({ checks: { scheduled_job: { failures: 10 }, worker_crash: { min_errors: 3, window_minutes: 60 }, schedule_removed: { enabled: false } } })).toEqual([]);
    for (const bad of [{ workloads: ["a/b"] }, { service: "shop.example.com" }, { agent: { version: "1.2.3" } }, { diagnostics: {} },
      { checks: { scheduled_job: { failures: 0 } } }, { checks: { scheduled_job: { failures: 11 } } }, { checks: { worker_crash: { window_minutes: 61 } } }]) {
      const issues = worker({ profile: "worker", ...bad });
      expect(issues.length, JSON.stringify(bad)).toBeGreaterThan(0);
      for (const issue of issues) expect(issue.path, JSON.stringify(bad)).toMatch(/^monitoring/);
    }
    expect(worker("../worker")).not.toEqual([]);
  });

  it("accepts the documented who-list entries", () => {
    const d = (who: unknown[]) => ({ name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], web: { access: { "/": ["staff"], "/a": who } } });
    for (const who of [
      ["staff"],
      ["everyone"],
      ["admins", "shop-team"],
      ["someone@example.com"],
      ["token:uptime"],
      ["ip:192.0.2.1", "ip:198.51.100.0/24", "ip:2001:db8::/32"],
      ["droplet:worker-1.example.com", "ip:192.0.2.1"],
      ["staff", "ip:partner-office"],
      ["staff", "worker:shop-staging"],
    ]) {
      expect(validate("droplet", d(who)), JSON.stringify(who)).toEqual([]);
    }
    for (const who of [[], ["Admins"], ["token:"], ["ip:example.com"], ["ip:Partner"], ["ip:"], ["staff", "staff"], ["droplet:"], ["droplet:Worker.example.com"], ["droplet:worker"], ["worker:"], ["worker:Shop"], ["worker:shop.example.com"]]) {
      expect(validate("droplet", d(who)), JSON.stringify(who)).toHaveLength(1);
    }
    // ssh takes the same entries (everyone and ip: are refused later, by src/checks).
    expect(validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["staff", "token:ci-prod", "admins", "someone@example.com"] })).toEqual([]);
  });

  it('requires web.access, and keys that are "/" or a path', () => {
    expect(validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], web: {} })).toEqual([
      { segments: ["web"], path: "web", message: 'missing required key "access"' },
    ]);
    expect(validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], web: { access: {} } }).map((i) => i.path)).toEqual(["web.access"]);
    expect(validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], web: { access: { "/": ["staff"], admin: ["staff"] } } })).toEqual([
      { segments: ["web", "access"], path: "web.access", message: 'a web.access key must be "/" or a path such as /admin' },
    ]);
  });

  it("firewall takes exactly the scalar enforce", () => {
    const d = (firewall: unknown) => validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], firewall });
    expect(d("enforce")).toEqual([]);
    expect(validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"] })).toEqual([]);
    for (const bad of ["report", "Enforce", "", { mode: "enforce" }, { mode: "enforce", droplet_id: 123456 }, true, 1, [], null]) {
      expect(d(bad).map((i) => i.path), JSON.stringify(bad)).toEqual(["firewall"]);
    }
    expect(d({ mode: "enforce", droplet_id: 123456 }).map((i) => i.message)).toEqual(['must be one of: "enforce"']);
  });

  it("tunnel takes a DigitalOcean region slug", () => {
    const d = (tunnel: unknown) => validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], tunnel });
    expect(d("nyc1")).toEqual([]);
    expect(d("blr1")).toEqual([]);
    for (const bad of ["NYC1", "nyc", "nyc12", "", 1, {}, null]) {
      expect(d(bad).map((i) => i.path), JSON.stringify(bad)).toEqual(["tunnel"]);
    }
  });

  it("rejects a group named staff or everyone", () => {
    for (const name of ["staff", "everyone"]) {
      const issues = validate("account", { groups: { [name]: ["a@example.com"] } }).filter((i) => i.path === "groups");
      expect(issues.map((i) => i.message), name).toContain("a group name is lowercase letters, digits and dashes, starting with a letter, and not staff or everyone");
    }
    expect(validate("account", { groups: { admins: ["a@example.com"] } }).filter((i) => i.path.startsWith("groups"))).toEqual([]);
  });
});
