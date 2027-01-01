import { describe, expect, it } from "vitest";
import { fieldAt, optionalKeys } from "../src/editor/schemaWalk";
import { EditDoc } from "../src/editor/doc";
import { seed } from "../src/editor/fields";

describe("fieldAt", () => {
  it("fieldAt resolves web.access values as who", () => {
    expect(fieldAt("droplet", ["web", "access", "/admin"])?.kind).toBe("who");
    expect(fieldAt("droplet", ["web", "access", "/admin", 0])?.kind).toBe("who");
    expect(fieldAt("droplet", ["web", "access"])?.kind).toBe("map");
  });

  it("fieldAt resolves allow.droplet[0].ports[0] as port", () => {
    expect(fieldAt("droplet", ["allow", "droplet", 0, "ports", 0])?.kind).toBe("port");
    expect(fieldAt("droplet", ["allow", "droplet", 0, "ports"])?.kind).toBe("port");
    expect(fieldAt("droplet", ["allow", "tunnel", 0, "port"])?.kind).toBe("port");
  });

  it("who-lists, including the tunnel's own who", () => {
    expect(fieldAt("droplet", ["ssh"])?.kind).toBe("who");
    expect(fieldAt("droplet", ["owners", 0])?.kind).toBe("who");
    expect(fieldAt("droplet", ["allow", "tunnel", 0, "who"])?.kind).toBe("who");
    expect(fieldAt("droplet", ["allow", "tunnel", 0, "who", 0])?.kind).toBe("who");
  });

  it("paths, domains, enums, booleans, objects", () => {
    expect(fieldAt("droplet", ["web", "health_path"])?.kind).toBe("path");
    expect(fieldAt("droplet", ["name"])?.kind).toBe("domain");
    expect(fieldAt("droplet", ["allow", "droplet", 0, "from"])?.kind).toBe("domain");
    expect(fieldAt("droplet", ["env"])?.kind).toBe("enum");
    expect(fieldAt("droplet", ["frozen"])?.kind).toBe("boolean");
    expect(fieldAt("droplet", ["web"])?.kind).toBe("object");
    expect(fieldAt("droplet", ["monitoring", "workloads"])?.kind).toBe("array");
    expect(fieldAt("droplet", ["description"])?.kind).toBe("string");
    expect(fieldAt("account", ["groups"])?.kind).toBe("map");
    expect(fieldAt("account", ["cloudflare", "guards", "max_deletes"])?.kind).toBe("string");
  });

  it("follows shared monitoring definitions across schema files", () => {
    expect(fieldAt("droplet", ["monitoring", "diagnostics", "traces", "slow_request_seconds"])).toMatchObject({
      required: false, schema: { type: "number" }, description: expect.stringContaining("seconds"),
    });
    expect(fieldAt("monitoring", ["diagnostics", "traces", "slow_request_seconds"])?.required).toBe(true);
    expect(fieldAt("account", ["monitoring", "agent", "version"])?.description).toContain("X.Y.Z");
    expect(fieldAt("droplet", ["monitoring", "constructor"])).toBeUndefined();
  });

  it("offers monitoring selectors for both YAML forms, distinct from the creation profile", () => {
    expect(fieldAt("droplet", ["monitoring"], "django")?.kind).toBe("monitoring-profile");
    expect(fieldAt("droplet", ["monitoring"], { profile: "django" })?.kind).toBe("object");
    expect(fieldAt("droplet", ["monitoring", "profile"])?.kind).toBe("monitoring-profile");
    expect(fieldAt("droplet", ["profile"])?.kind).toBe("string");
    for (const file of ["account", "droplet"] as const) {
      expect(fieldAt(file, ["monitoring", "agent", "version"])?.kind).toBe("agent-version");
    }
    expect(fieldAt("monitoring", ["agent"])).toBeUndefined();
    expect(fieldAt("droplet", ["monitoring", "checks", "http_5xx", "severity"])?.enumMeanings?.major).toContain("15 minutes");
  });

  it("keeps shorthand on selection and only expands it for a requested override, without copying defaults", () => {
    const doc = EditDoc.parse("name: shop.example.com\nrepo: https://github.com/example-org/app\nprofile: base\nmonitoring: web  # selected\n", "droplet");
    doc.set(["monitoring"], "django");
    expect(doc.toString()).toContain("monitoring: django");
    doc.addKey(["monitoring"], "diagnostics", seed("droplet", ["monitoring", "diagnostics"]));
    doc.addKey(["monitoring", "diagnostics"], "traces", seed("droplet", ["monitoring", "diagnostics", "traces"]));
    doc.set(["monitoring", "diagnostics", "traces", "enabled"], false);
    doc.set(["monitoring", "diagnostics", "traces", "slow_request_seconds"], 1.5);
    expect(doc.get(["monitoring"])).toEqual({ profile: "django", diagnostics: { traces: { enabled: false, slow_request_seconds: 1.5 } } });
    expect(doc.toString()).toContain("# selected");
    doc.set(["monitoring", "profile"], "web");
    doc.remove(["monitoring", "diagnostics", "traces", "slow_request_seconds"]);
    expect(doc.get(["monitoring"])).toEqual({ profile: "web", diagnostics: { traces: { enabled: false } } });
    expect(doc.get(["profile"])).toBe("base");
  });

  it("keeps legacy fields editable and exposes aliased web callers to the Called by summary", () => {
    const text = [
      "name: shop.example.com",
      "description: before",
      "ssh: [admins]",
      "web:",
      "  access:",
      "    /: [staff]",
      "    /api: &callers [droplet:worker.example.com]",
      "    /queue: *callers  # same callers",
      "",
    ].join("\n");
    const doc = EditDoc.parse(text, "droplet");
    doc.set(["description"], "after");
    expect(doc.toString()).toBe(text.replace("before", "after"));
    expect(doc.readOnlyReason).toBeUndefined();
    expect(doc.get([])).toMatchObject({ web: { access: { "/queue": ["droplet:worker.example.com"] } } });
    expect(doc.get(["web", "access"])).toMatchObject({ "/queue": ["droplet:worker.example.com"] });
    doc.addKey([], "env", "prod");
    doc.remove(["description"]);
    expect(doc.get(["env"])).toBe("prod");
    expect(doc.get(["description"])).toBeUndefined();
    expect(doc.toString()).toContain("/queue: *callers  # same callers");
  });

  it("protects a monitoring alias and its anchor even in separate fields", () => {
    const text = "description: before\nprofile: &name web\nmonitoring: *name\n";
    const doc = EditDoc.parse(text, "droplet");
    doc.set(["profile"], "other");
    doc.addKey(["monitoring"], "mode", "live");
    doc.remove(["monitoring"]);
    doc.set(["description"], "after");
    expect(doc.toString()).toBe(text.replace("before", "after"));
  });

  it("protects both an alias and its anchor from all form mutations", () => {
    const text = "monitoring:\n  checks:\n    brand_unreachable: &off {enabled: false}\n    http_4xx_spike: *off\n";
    const doc = EditDoc.parse(text, "droplet");
    const checks = ["monitoring", "checks"];
    doc.set([...checks, "http_4xx_spike", "enabled"], true);
    doc.remove([...checks, "brand_unreachable"]);
    doc.addKey(checks, "http_4xx_spike", {});
    doc.set([], {});
    expect(doc.toString()).toBe(text);
    expect(doc.readOnlyAt(["monitoring"])).toMatch(/YAML alias/i);
  });

  it.each(["checks: &loop [*loop]\n", "checks: *missing\n"])("does not follow recursive or unresolved aliases: %s", (text) => {
    const doc = EditDoc.parse(text, "monitoring");
    expect(doc.readOnlyReason).toMatch(/YAML alias/i);
    expect(doc.toString()).toBe(text);
  });

  it("keeps unrelated files editable when comments and quoted values mention aliases", () => {
    const doc = EditDoc.parse('description: "*example" # &off *off\nmonitoring: web\n', "droplet");
    expect(doc.readOnlyReason).toBeUndefined();
    doc.set(["monitoring"], "django");
    expect(doc.toString()).toContain("monitoring: django");
  });

  it("descriptions prefer the property's own over the definition's", () => {
    expect(fieldAt("droplet", ["name"])?.description).toMatch(/^The Droplet name/);
    expect(fieldAt("droplet", ["web"])?.description).toMatch(/^The droplet's site/);
    expect(fieldAt("droplet", ["web", "access", "/admin", 0])?.description).toMatch(/^A who-list entry/);
  });

  it("enum meanings come from x-enum-descriptions", () => {
    expect(fieldAt("droplet", ["swarm", "role"])?.enumMeanings?.manager).toMatch(/control plane/);
    expect(fieldAt("account", ["oneuptime", "mode"])?.enumMeanings).toBeDefined();
    expect(fieldAt("droplet", ["description"])?.enumMeanings).toBeUndefined();
  });

  it("required is the unconditional set: properties' required and allOf", () => {
    expect(fieldAt("droplet", ["name"])?.required).toBe(true);
    expect(fieldAt("droplet", ["ssh"])?.required).toBe(true);
    expect(fieldAt("droplet", ["env"])?.required).toBe(true);
    expect(fieldAt("droplet", ["web", "access"])?.required).toBe(true);
    expect(fieldAt("droplet", ["allow", "tunnel", 0, "who"])?.required).toBe(true);
    expect(fieldAt("droplet", ["profile"])?.required).toBe(false);
  });

  it("unknown paths are undefined", () => {
    expect(fieldAt("droplet", ["nosuch"])).toBeUndefined();
    expect(fieldAt("droplet", ["name", "x"])).toBeUndefined();
    expect(fieldAt("profile", ["web"])).toBeUndefined();
  });
});

describe("optionalKeys", () => {
  it("optionalKeys lists absent properties in order, without the deprecated ones", () => {
    const keys = optionalKeys("droplet", [], ["name", "ssh", "web"]);
    expect(keys.map((k) => k.key)).toEqual(["description", "repo", "profile", "env", "frozen", "owners", "allow", "swarm", "tunnel", "monitoring"]);
    expect(fieldAt("droplet", ["firewall"])).toMatchObject({ kind: "enum", required: false, schema: { enum: ["enforce"] } });
    expect(fieldAt("droplet", ["firewall", "droplet_id"])).toBeUndefined();
    expect(keys.find((k) => k.key === "env")?.description).toMatch(/^Environment/);
    expect(optionalKeys("droplet", ["web"], ["access"]).map((k) => k.key)).toEqual(["origin", "hostnames", "login"]);
  });

  it("offers one hostname and a list of proxies for a Worker, not the old hostnames and previews", () => {
    expect(optionalKeys("worker", [], ["name", "repo", "owners"]).map((k) => k.key)).toEqual(["description", "hostname", "proxies", "staging", "access", "claude_connector", "frozen", "monitoring"]);
    expect(fieldAt("worker", ["hostname"])).toMatchObject({ kind: "domain", schema: { type: "string" } });
    expect(fieldAt("worker", ["proxies"])).toMatchObject({ kind: "domain", schema: { type: "array" } });
    expect(optionalKeys("worker", ["staging"], []).map((k) => k.key)).toEqual(["tokens", "public_paths"]);
    // A file that still has them can be edited.
    expect(fieldAt("worker", ["hostnames"])?.kind).toBe("domain");
  });

  it("maps and leaves have no fixed keys", () => {
    expect(optionalKeys("droplet", ["web", "access"], ["/"])).toEqual([]);
    expect(optionalKeys("droplet", ["name"], [])).toEqual([]);
  });
});
