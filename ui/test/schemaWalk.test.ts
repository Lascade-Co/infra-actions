import { describe, expect, it } from "vitest";
import { fieldAt, optionalKeys } from "../src/editor/schemaWalk";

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
    expect(fieldAt("droplet", ["monitors", 0, "path"])?.kind).toBe("path");
    expect(fieldAt("droplet", ["name"])?.kind).toBe("domain");
    expect(fieldAt("droplet", ["allow", "droplet", 0, "from"])?.kind).toBe("domain");
    expect(fieldAt("droplet", ["env"])?.kind).toBe("enum");
    expect(fieldAt("droplet", ["frozen"])?.kind).toBe("boolean");
    expect(fieldAt("droplet", ["web"])?.kind).toBe("object");
    expect(fieldAt("droplet", ["monitors"])?.kind).toBe("array");
    expect(fieldAt("droplet", ["description"])?.kind).toBe("string");
    expect(fieldAt("account", ["groups"])?.kind).toBe("map");
    expect(fieldAt("account", ["cloudflare", "guards", "max_deletes"])?.kind).toBe("string");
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
    expect(fieldAt("droplet", ["env"])?.required).toBe(false);
    expect(fieldAt("droplet", ["web", "access"])?.required).toBe(true);
    expect(fieldAt("droplet", ["allow", "tunnel", 0, "who"])?.required).toBe(true);
  });

  it("unknown paths are undefined", () => {
    expect(fieldAt("droplet", ["nosuch"])).toBeUndefined();
    expect(fieldAt("droplet", ["name", "x"])).toBeUndefined();
    expect(fieldAt("profile", ["web"])).toBeUndefined();
  });
});

describe("optionalKeys", () => {
  it("optionalKeys lists absent properties in order", () => {
    const keys = optionalKeys("droplet", [], ["name", "ssh", "web"]);
    expect(keys.map((k) => k.key)).toEqual(["description", "profile", "env", "frozen", "owners", "monitors", "health", "allow", "swarm", "firewall", "tunnel"]);
    expect(fieldAt("droplet", ["firewall"])).toMatchObject({ kind: "enum", required: false, schema: { enum: ["enforce"] } });
    expect(fieldAt("droplet", ["firewall", "droplet_id"])).toBeUndefined();
    expect(keys.find((k) => k.key === "env")?.description).toMatch(/^Environment/);
    expect(optionalKeys("droplet", ["web"], ["access"]).map((k) => k.key)).toEqual(["origin", "hostnames", "health_path", "health_accept_app_404"]);
  });

  it("maps and leaves have no fixed keys", () => {
    expect(optionalKeys("droplet", ["web", "access"], ["/"])).toEqual([]);
    expect(optionalKeys("droplet", ["name"], [])).toEqual([]);
  });
});
