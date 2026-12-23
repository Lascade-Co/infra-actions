import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import type { Diagnostic } from "../../src/core/diagnostics.js";
import type { InfraFiles } from "../../src/core/loader.js";
import { EditDoc } from "../src/editor/doc";
import { checkEdit } from "../src/model/validate";
import { accessPathProblem, diagnosticsAt, fileOf, joinPort, seed, splitPort, whoContext } from "../src/editor/fields";

const d = (path?: string): Diagnostic => ({ level: "error", code: "x", message: path ?? "(none)", ...(path !== undefined ? { path } : {}) });
const at = (ds: Diagnostic[], ...args: Parameters<typeof diagnosticsAt> extends [unknown, ...infer R] ? R : never) =>
  diagnosticsAt(ds, ...args).map((x) => x.message);

describe("diagnosticsAt", () => {
  const ds = [d("ssh[0]"), d("sshx"), d(), d("web"), d('web.access["/admin"][0]'), d('web.access["/"]'), d("web.origin"), d("allow.droplet[1].ports[0]")];

  it("a who-list row shows its entries' diagnostics", () => {
    expect(at(ds, ["ssh"])).toEqual(["ssh[0]"]);
  });

  it("an access path row shows its chips' diagnostics", () => {
    expect(at(ds, ["web", "access", "/admin"])).toEqual(['web.access["/admin"][0]']);
    expect(at(ds, ["web", "access", "/"])).toEqual(['web.access["/"]']);
  });

  it("a container row leaves its children's diagnostics to their rows", () => {
    expect(at(ds, ["web"], ["origin", "access"])).toEqual(["web"]);
    // A diagnostic under a key that isn't present stays with the container.
    expect(at(ds, ["web"], ["access"])).toEqual(["web", "web.origin"]);
    expect(at(ds, ["allow", "droplet"], [0])).toEqual(["allow.droplet[1].ports[0]"]);
  });

  it("the root keeps diagnostics without a path or under absent keys", () => {
    expect(at(ds, [], ["ssh", "web", "allow"])).toEqual(["sshx", "(none)"]);
  });
});

describe("ports", () => {
  it("splits and joins port text", () => {
    expect(splitPort("443/tcp")).toEqual({ number: "443", protocol: "tcp" });
    expect(splitPort("8000-8010/udp")).toEqual({ number: "8000-8010", protocol: "udp" });
    expect(splitPort("8080")).toEqual({ number: "8080", protocol: "tcp" });
    expect(joinPort(" 443 ", "udp")).toBe("443/udp");
  });
});

describe("whoContext", () => {
  it("names the who-list a path is", () => {
    expect(whoContext(["ssh"])).toBe("ssh");
    expect(whoContext(["owners"])).toBe("owners");
    expect(whoContext(["web", "access", "/"])).toBe("web");
    expect(whoContext(["allow", "tunnel", 0, "who"])).toBe("tunnel");
  });
});

describe("seed", () => {
  it("starts added fields empty, with required children", () => {
    expect(seed("droplet", ["web"])).toEqual({ access: { "/": ["staff"] } });
    expect(seed("droplet", ["ssh"])).toEqual([]);
    expect(seed("droplet", ["env"])).toBe("");
    expect(seed("droplet", ["frozen"])).toBe(false);
    expect(seed("droplet", ["swarm"])).toEqual({ cluster: "" });
    expect(seed("droplet", ["allow", "droplet", 0])).toEqual({ from: "", ports: [] });
    expect(seed("droplet", ["monitoring", "diagnostics", "traces", "slow_request_seconds"])).toBeNull();
  });
});

describe("accessPathProblem", () => {
  it("rejects duplicates and non-paths, accepts a new path", () => {
    expect(accessPathProblem("/x", ["/", "/admin"])).toBeUndefined();
    expect(accessPathProblem("/Admin/", ["/", "/admin"])).toMatch(/same path as "\/admin"/);
    expect(accessPathProblem("/", ["/admin"])).toBe("/ is always listed");
    expect(accessPathProblem("admin", [])).toMatch(/isn't a path/);
    expect(accessPathProblem("/a?b", [])).toMatch(/isn't a path/);
  });
});

describe("a new access path", () => {
  it("starts as [staff]", () => {
    expect(seed("droplet", ["web", "access", "/x"])).toEqual(["staff"]);
  });

  it("keeps the file loadable, so the other checks still run", () => {
    const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));
    const files: InfraFiles = {};
    for (const e of readdirSync(EXAMPLES, { recursive: true, withFileTypes: true })) {
      if (e.isFile()) files[relative(EXAMPLES, join(e.parentPath, e.name)).split(sep).join("/")] = readFileSync(join(e.parentPath, e.name), "utf8");
    }
    const path = fileOf("droplet", "shop.example.com");
    expect(path).toBe("droplets/shop.example.com.yaml");
    const doc = EditDoc.parse(files[path]!, "droplet");
    const blocked = () => checkEdit(files, path, doc.toString()).blocking.length > 0;
    expect(blocked()).toBe(false);
    doc.addKey(["web", "access"], "/x", seed("droplet", ["web", "access", "/x"]));
    expect(blocked()).toBe(false);
    doc.set(["web", "access", "/x"], []);
    expect(blocked()).toBe(true);
  });
});
