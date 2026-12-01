import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import type { InfraFiles } from "../../src/core/loader.js";
import { checkEdit } from "../src/model/validate";

const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));
const files: InfraFiles = {};
for (const e of readdirSync(EXAMPLES, { recursive: true, withFileTypes: true })) {
  if (e.isFile()) files[relative(EXAMPLES, join(e.parentPath, e.name)).split(sep).join("/")] = readFileSync(join(e.parentPath, e.name), "utf8");
}
const SHOP = "droplets/shop.example.com.yaml";

describe("checkEdit", () => {
  it("unchanged file passes", () => {
    expect(checkEdit(files, SHOP, files[SHOP]!).status).toBe("file-checks-pass");
  });

  it("broken yaml returns load diagnostics only", () => {
    const r = checkEdit(files, SHOP, "name: [unclosed");
    expect(r.load.some((d) => d.level === "error")).toBe(true);
    expect(r.checks).toEqual([]);
    expect(r.status).toBe("errors");
  });

  it("unknown group is reported on the field", () => {
    const text = files[SHOP]!.replace(/^ssh:.*$/m, "ssh: [nosuch]");
    const r = checkEdit(files, SHOP, text);
    expect(r.forFile.some((d) => d.path?.startsWith("ssh"))).toBe(true);
  });

  it("removing a referenced droplet shows elsewhere", () => {
    const gone = "droplets/worker.example.com.yaml";
    const r = checkEdit(files, gone, null, checkEdit(files, gone, files[gone]!));
    expect(r.elsewhere.some((d) => d.code === "unknown-droplet" && d.file === SHOP)).toBe(true);
    expect(r.status).toBe("errors");
  });

  it("new droplet without profile gets the hint", () => {
    const r = checkEdit(files, "droplets/new.example.com.yaml", "ssh: [admins]\n");
    expect(r.hints).toContain("Without a profile, this droplet must already exist in DigitalOcean.");
  });

  it("another file that doesn't load: checks wait and its errors are listed", () => {
    const broken: InfraFiles = { ...files, "droplets/broken.example.com.yaml": "name: [unclosed" };
    const baseline = checkEdit(broken, SHOP, broken[SHOP]!);
    const r = checkEdit(broken, SHOP, broken[SHOP]!, baseline);
    expect(r.status).toBe("checks-waiting");
    expect(r.checks).toEqual([]);
    expect(r.blocking.length).toBeGreaterThan(0);
    expect(r.blocking.every((d) => d.level === "error")).toBe(true);
    expect(r.blocking.some((d) => d.file === "droplets/broken.example.com.yaml")).toBe(true);
  });

  it("checks that ran have nothing blocking", () => {
    expect(checkEdit(files, SHOP, files[SHOP]!).blocking).toEqual([]);
  });

  it("this file not loading is an error, and it blocks the checks", () => {
    const r = checkEdit(files, SHOP, "name: [unclosed");
    expect(r.status).toBe("errors");
    expect(r.blocking.some((d) => d.file === SHOP)).toBe(true);
  });

  it("retiring while another file doesn't load: the blockers are listed, not an empty list", () => {
    const broken: InfraFiles = { ...files, "droplets/broken.example.com.yaml": "name: [unclosed" };
    const gone = "droplets/worker.example.com.yaml";
    const r = checkEdit(broken, gone, null, checkEdit(broken, gone, broken[gone]!));
    expect(r.status).toBe("checks-waiting");
    expect(r.elsewhere).toEqual([]);
    expect(r.blocking.some((d) => d.file === "droplets/broken.example.com.yaml")).toBe(true);
  });
});
