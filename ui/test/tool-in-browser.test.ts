// The tool's loader and checks (../src), run under the browser aliases from vite.config.ts. The test
// reads examples/infra with Node's own fs and path ("fs", "path": no "node:" prefix, so not aliased).
import { readdirSync, readFileSync } from "fs";
import * as aliasedCrypto from "node:crypto";
import * as aliasedFs from "node:fs";
import * as aliasedFsPromises from "node:fs/promises";
import * as aliasedPath from "node:path";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { checkConfig } from "../../src/checks/index.js";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import { checkEdit } from "../src/model/validate";
import { EditDoc } from "../src/editor/doc";
import * as cryptoShim from "../src/shims/node-crypto";
import * as fsShim from "../src/shims/node-fs";
import * as fsPromisesShim from "../src/shims/node-fs-promises";
import * as pathShim from "../src/shims/node-path";

const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));

function readTree(root: string): InfraFiles {
  const files: InfraFiles = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const abs = join(entry.parentPath, entry.name);
    files[relative(root, abs).split(sep).join("/")] = readFileSync(abs, "utf8");
  }
  return files;
}

describe("tool in the browser", () => {
  // Vite falls back to the real module when an alias target does not resolve, so the test below
  // would pass on Node's own modules. This one fails unless every "node:" import reaches its shim.
  it("node: imports resolve to the browser shims", () => {
    expect(aliasedFs.readFileSync).toBe(fsShim.readFileSync);
    expect(aliasedFsPromises.readFile).toBe(fsPromisesShim.readFile);
    expect(aliasedPath.join).toBe(pathShim.join);
    expect(aliasedCrypto.createHash).toBe(cryptoShim.createHash);
  });

  it("validates monitoring profiles, a shorthand reference and release data under the browser aliases", () => {
    const files = readTree(EXAMPLES);
    files["monitoring/web.yaml"] = "name: web\nchecks: {}\ndiagnostics: {}\nincident: { recovery_minutes: 30 }\n";
    files["droplets/shop.example.com.yaml"] += "\nmonitoring: web\n";
    files["agent-releases/1.0.0.yaml"] = `version: 1.0.0\nsha256: { linux-arm64: ${"a".repeat(64)} }\n`;
    const result = loadInfraFiles(files);
    expect(result.diagnostics).toEqual([]);
    expect(result.config?.monitoringProfiles.web?.name).toBe("web");
    expect(result.config?.agentReleases["1.0.0"]?.version).toBe("1.0.0");
    expect(result.config?.droplets.find(({ file }) => file.name === "shop.example.com")?.file.monitoring).toBe("web");
  });

  it("previews inherited and overridden values from the current edit, not the original files", () => {
    const files = readTree(EXAMPLES);
    const path = "droplets/shop.example.com.yaml";
    const profile = "monitoring/web.yaml";
    files[profile] = "name: web\nchecks: {http_unavailable: {enabled: true, severity: critical, duration_minutes: 5}}\ndiagnostics: {}\nincident: {recovery_minutes: 30}\n";
    files[path] += "\nmonitoring: {profile: web, checks: {http_unavailable: {enabled: false, severity: critical}}}\n";
    const edited = files[profile].replace("minutes: 5", "minutes: 8");
    const preview = checkEdit(files, profile, edited).monitoring;
    expect(preview).toHaveLength(1);
    expect(preview[0]).toMatchObject({ node: "shop.example.com", profile: "web", effective: { mode: "shadow", needsAgent: false } });
    expect(preview[0]!.rows).toEqual(expect.arrayContaining([
      { path: "checks.http_unavailable.enabled", value: false, source: "override" },
      { path: "checks.http_unavailable.severity", value: "critical", source: "override" },
      { path: "checks.http_unavailable.duration_minutes", value: 8, source: "inherited" },
    ]));
    const doc = EditDoc.parse(files[path]!, "droplet");
    doc.remove(["monitoring", "checks", "http_unavailable", "enabled"]);
    const previewAfter = checkEdit(files, path, doc.toString()).monitoring;
    expect(previewAfter[0]!.rows).toContainEqual({ path: "checks.http_unavailable.enabled", value: true, source: "inherited" });
    expect(doc.get(["monitoring"])).toEqual({ profile: "web", checks: { http_unavailable: { severity: "critical" } } });
    doc.remove(["monitoring"]);
    expect(checkEdit(files, path, doc.toString()).monitoring).toEqual([]);
  });

  it("never silently re-enables a check when adding severity under an aliased false override", () => {
    const files = readTree(EXAMPLES);
    const path = "droplets/shop.example.com.yaml";
    files["monitoring/web.yaml"] = [
      "name: web",
      "checks:",
      "  brand_unreachable: {enabled: true, severity: major}",
      "  http_4xx_spike: {enabled: true, severity: major}",
      "diagnostics: {}",
      "incident: {recovery_minutes: 30}",
    ].join("\n");
    const text = `${files[path]}\nmonitoring:\n  profile: web\n  checks: {brand_unreachable: &off {enabled: false}, http_4xx_spike: *off} # keep disabled\n`;
    const doc = EditDoc.parse(text, "droplet");
    doc.addKey(["monitoring", "checks", "http_4xx_spike"], "severity", "minor");
    const result = checkEdit(files, path, doc.toString());
    expect(result.status).toBe("file-checks-pass");
    expect(result.monitoring[0]?.effective?.settings.checks).toEqual({
      brand_unreachable: { enabled: false, severity: "major" },
      http_4xx_spike: { enabled: false, severity: "major" },
    });
    expect(doc.readOnlyAt(["monitoring", "checks", "http_4xx_spike"])).toMatch(/YAML alias/i);
    expect(doc.toString()).toBe(text);
  });

  it("distinguishes inactive inherited traces, pending app tracing, fleet pins and explicit pins", () => {
    const files = readTree(EXAMPLES);
    const path = "droplets/shop.example.com.yaml";
    files["monitoring/django.yaml"] = "name: django\nchecks: {}\ndiagnostics: {traces: {enabled: true, slow_request_seconds: 4}}\nincident: {recovery_minutes: 30}\n";
    files["account.yaml"] = files["account.yaml"]!.replace("  service_tokens:", "  service_tokens:\n    infra-monitoring: 00000000-0000-4000-8000-000000000106") + "\nmonitoring: {agent: {version: 1.0.0}}\n";
    files["agent-releases/1.0.0.yaml"] = `version: 1.0.0\nsha256: {linux-amd64: ${"a".repeat(64)}}\n`;
    files["agent-releases/1.0.1.yaml"] = `version: 1.0.1\nsha256: {linux-arm64: ${"b".repeat(64)}}\n`;
    const preview = (value: string) => checkEdit(files, path, `${files[path]}\nmonitoring: ${value}\n`).monitoring[0];
    const inactive = preview("django");
    expect(inactive).toMatchObject({ tracePending: false, effective: { needsAgent: false } });
    expect(inactive!.rows).toContainEqual({ path: "diagnostics.traces.enabled", value: false, source: "inactive" });
    expect(inactive!.notes.join(" ")).toContain("stack/service");
    const pending = preview("{profile: django, workloads: [shop/web]}");
    expect(pending).toMatchObject({ tracePending: true, effective: { needsAgent: true }, release: { sha256: { "linux-amd64": "a".repeat(64) } } });
    expect(pending!.rows).toContainEqual({ path: "agent.version", value: "1.0.0", source: "fleet" });
    expect(JSON.stringify(pending)).not.toContain("00000000-0000-4000-8000-000000000106");
    const pinned = preview("{profile: django, workloads: [shop/web], agent: {version: 1.0.1}}");
    expect(pinned!.rows).toContainEqual({ path: "agent.version", value: "1.0.1", source: "override" });
    expect(pinned!.release?.sha256).toEqual({ "linux-arm64": "b".repeat(64) });
    expect(preview("missing")?.effective).toBeUndefined();
    expect(preview("missing")?.notes.join(" ")).toContain("monitoring/missing.yaml");
  });

  it("shows an explicit node-only pin, not a fleet override, on a frozen standalone node", () => {
    const files = readTree(EXAMPLES);
    const path = "droplets/shop.example.com.yaml";
    files["account.yaml"] = files["account.yaml"]!.replace("  service_tokens:", "  service_tokens:\n    infra-monitoring: 00000000-0000-4000-8000-000000000106");
    files["agent-releases/1.0.0.yaml"] = `version: 1.0.0\nsha256: {linux-amd64: ${"a".repeat(64)}}\n`;
    const text = `${files[path]}\nfrozen: true\nmonitoring: {agent: {version: 1.0.0}, diagnostics: {host_metrics: true}, incident: {recovery_minutes: 30}}\n`;
    const view = checkEdit(files, path, text).monitoring[0];
    expect(view).toMatchObject({ frozen: true, effective: { needsAgent: true } });
    expect(view!.rows).toContainEqual({ path: "agent.version", value: "1.0.0", source: "explicit" });
    expect(view!.rows).toContainEqual({ path: "diagnostics.host_metrics", value: true, source: "explicit" });
  });

  it("loader and checks run on examples/infra under the browser aliases", () => {
    const result = loadInfraFiles(readTree(EXAMPLES));
    expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    const config = result.config!;
    expect(checkConfig(config).filter((d) => d.level === "error")).toEqual([]);
    expect(config.droplets.length).toBe(6);
  });
});
