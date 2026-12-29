// The offline v1 contracts: monitoring profiles, droplet and account blocks, agent releases,
// observations and the config hash. Everything here is synthetic (example.com names, made-up
// digests). test/fixtures/monitoring/v1.json is shared with the agent and the Worker tests.

import { createHash } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml, stringify } from "yaml";
import { dropletFromData, loadInfraDir, loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import { monitoringWorkerOrigin } from "../../src/monitoring/resolve.js";
import { displayName, workerOf, workerService } from "../../src/monitoring/worker-contract.js";
import { validate, validateAgentObservation, validateMonitoringSettings } from "../../src/core/schema.js";
import type { Settings } from "../../src/monitoring/types.js";
import v1 from "../fixtures/monitoring/v1.json" with { type: "json" };
import { exampleWith, tempDir } from "../helpers.js";

const PROFILE = "monitoring/django.yaml";
const RELEASE = "agent-releases/1.2.3.yaml";
const DROPLET = "droplets/demo.example.com.yaml";
const DROPLET_HEAD = "name: demo.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [staff]\n";
const MANIFEST = { version: "1.2.3", sha256: { "linux-amd64": "a".repeat(64), "linux-arm64": "b".repeat(64) } };

const profileText = stringify({ name: "django", description: "Example Django profile", ...v1.settings });

/** Writes the files into a temp directory, runs `fn` on it and always removes it. */
async function onDisk<T>(files: InfraFiles, fn: (dir: string) => Promise<T>): Promise<T> {
  const t = await tempDir();
  try {
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(t.dir, rel)), { recursive: true });
      await writeFile(join(t.dir, rel), text);
    }
    return await fn(t.dir);
  } finally {
    await t.cleanup();
  }
}

describe("monitoring contracts", () => {
  it("names a Worker's service after the Worker, and reads the name back", () => {
    expect(workerService("mail-engine")).toBe("mail-engine.worker.internal");
    expect(workerOf(workerService("mail-engine"))).toBe("mail-engine");
    expect(workerOf("shop.example.com")).toBeUndefined();
    expect(workerOf("a.b.worker.internal")).toBeUndefined();
    expect(displayName(workerService("mail-engine"))).toBe("mail-engine");
    expect(displayName("shop.example.com")).toBe("shop.example.com");
  });

  it("loads_closed_contracts", async () => {
    const files = await exampleWith({
      [PROFILE]: profileText,
      [RELEASE]: stringify(MANIFEST),
      [DROPLET]:
        `${DROPLET_HEAD}profile: ubuntu-4\n` +
        "monitoring:\n  profile: django\n  mode: live\n  service: shop.example.com\n  agent: { version: 1.2.3 }\n  workloads: [shop/web, shop/tasks]\n" +
        "  diagnostics: { host_metrics: false, traces: { slow_request_seconds: 130 } }\n  checks: { http_5xx: { min_ratio: 0.1 } }\n",
      "droplets/short.example.com.yaml": "name: short.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [staff]\nmonitoring: django\n",
      // Explicit core tags that yield plain JSON data stay usable.
      "droplets/tagged.example.com.yaml": "name: tagged.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [staff]\nmonitoring: !!map { profile: !!str django, workloads: !!seq [ !!str shop/web ] }\n",
    });
    files["account.yaml"] += "\nmonitoring:\n  agent: { version: 1.2.3 }\n";

    const result = loadInfraFiles(files);
    expect(result.diagnostics).toEqual([]);
    const config = result.config!;
    expect(config.monitoringProfiles.django!.name).toBe("django");
    expect(config.monitoringProfiles.django).toMatchObject({ description: "Example Django profile", incident: { recovery_minutes: 30 } });
    expect(config.agentReleases["1.2.3"]).toEqual(MANIFEST);
    expect(config.account.monitoring).toEqual({ agent: { version: "1.2.3" } });
    const droplet = (name: string) => config.droplets.find((d) => d.file.name === name)!.file;
    // `profile:` is still the DigitalOcean creation profile; the monitoring profile is monitoring.profile.
    expect(droplet("demo.example.com")).toMatchObject({ profile: "ubuntu-4" });
    expect(droplet("demo.example.com").monitoring).toEqual({
      profile: "django",
      mode: "live",
      service: "shop.example.com",
      agent: { version: "1.2.3" },
      workloads: ["shop/web", "shop/tasks"],
      diagnostics: { host_metrics: false, traces: { slow_request_seconds: 130 } },
      checks: { http_5xx: { min_ratio: 0.1 } },
    });
    expect(droplet("short.example.com").monitoring).toBe("django");
    expect(droplet("tagged.example.com").monitoring).toEqual({ profile: "django", workloads: ["shop/web"] });
    expect(Object.hasOwn(droplet("worker.example.com"), "monitoring")).toBe(false);

    // The same payload read from disk gives the same result: the directory reader finds both new folders.
    expect(await onDisk(files, loadInfraDir)).toEqual(result);
    // A droplet given as data keeps the block as written too.
    expect(dropletFromData({ name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["staff"], monitoring: "django" }).file?.monitoring).toBe("django");
    expect(dropletFromData({ name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["staff"], monitoring: { mode: "shadow" } }).file?.monitoring).toEqual({ mode: "shadow" });
  });

  // Shallow YAML, but the links between distinct anchors can exceed the JS call stack.
  const links = (wrap: (alias: string) => string) =>
    Array.from({ length: 10_000 }, (_, i) => `- &a${i + 1} ${wrap(`*a${i}`)}\n`).join("");
  const mergeChain = `chain:\n- &a0 { monitoring: django }\n${links((a) => `{<<: ${a}}`)}<<: *a10000\n`;
  const keyChain = `keys:\n- &a0 [monitoring]\n${links((a) => `[${a}]`)}!!merge <<: { *a10000 : django }\n`;
  it.each([
    ["an aliased key", "", "description: &key \"moni\\x74oring\"\n*key : !include django\n", "plain JSON tags"],
    ["an aliased merge sequence", "", "src: &s { monitoring: django }\nseq: &seq [{ description: legacy }, *s]\n!!merge <<: *seq\n", "merge keys"],
    ["a YAML 1.1 merge key tagged !!str", "%YAML 1.1\n---\n", "!!str <<: { monitoring: django }\n", "merge keys"],
    ["a merged sequence key", "", "!!merge <<: { [monitoring]: django }\n", "merge keys"],
    ["a merged nested sequence key behind an alias", "", "key: &k [[monitoring]]\n!!merge <<: { *k : django }\n", "merge keys"],
    ["a merged sequence key holding an aliased name", "", "description: &d monitoring\n!!merge <<: { [*d]: django }\n", "merge keys"],
    ["a merged sequence key after a cyclic key", "", "!!merge <<: { &k [*k]: unused, [monitoring]: django }\n", "merge keys"],
    ["a merged sequence key inside a merge source", "%YAML 1.1\n---\n", "<<: { <<: [ { [monitoring]: django } ] }\n", "merge keys"],
    ["a merged binary key", "", "!!merge <<: { !!binary bW9uaXRvcmluZw==: django }\n", "merge keys"],
    ["a binary root key", "", "!!binary bW9uaXRvcmluZw==: django\n", "plain JSON tags"],
    ["a sequence key in a root that merges itself", "%YAML 1.1\n---\n&r\n", "[monitoring]: django\n<<: *r\n", "merge keys"],
    ["a chain of 10000 merge sources", "%YAML 1.1\n---\n", mergeChain, "merge keys"],
    ["a merged key behind 10000 one-item sequences", "", keyChain, "merge keys"],
  ])("rejects monitoring YAML before conversion for %s", async (_label, directive, block, message) => {
    // If toJS runs first, the unresolved alias preempts the monitoring diagnostic.
    const files = await exampleWith({ [DROPLET]: `${directive}${DROPLET_HEAD}owners: *missing\n${block}` });
    const result = loadInfraFiles(files);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ file: DROPLET, code: "yaml", message: expect.stringContaining(message) }));
  });

  it("rejects_untrusted_inputs", async () => {
    const base = await exampleWith({});
    const text = profileText;
    const droplet = (block: string): InfraFiles => ({ [DROPLET]: `${DROPLET_HEAD}monitoring: ${block}\n` });

    interface Bad {
      label: string;
      run: () => boolean | Promise<boolean>;
    }
    // In memory: refused with `code` on `file` and no config.
    const inFiles = (changes: InfraFiles, code: string, file: string): Bad => ({
      label: `${code} in ${file}: ...${Object.values(changes)[0]!.slice(-70)}`,
      run: () => {
        const { config, diagnostics } = loadInfraFiles({ ...base, ...changes });
        return config === undefined && diagnostics.some((d) => d.level === "error" && d.code === code && d.file === file);
      },
    });
    // On disk: the directory reader's own protections.
    const onDiskBad = (label: string, files: InfraFiles, prepare: (dir: string) => Promise<void>, code: string, file: string): Bad => ({
      label: `disk: ${label}`,
      run: () =>
        onDisk({ ...base, ...files }, async (dir) => {
          await prepare(dir);
          const { config, diagnostics } = await loadInfraDir(dir);
          return config === undefined && diagnostics.some((d) => d.level === "error" && d.code === code && d.file === file);
        }),
    });

    const badInputs: Bad[] = [
      // Not data: URLs, binaries, exporters, includes, inheritance.
      inFiles({ [PROFILE]: `${text}url: https://binary.example.com/agent\n` }, "schema", PROFILE),
      inFiles({ [PROFILE]: `${text}exporters: { otlp: https://collector.example.com }\n` }, "schema", PROFILE),
      inFiles({ [PROFILE]: text.replace("traces:", "exporter: https://collector.example.com\n  traces:") }, "schema", PROFILE),
      inFiles({ [PROFILE]: `${text}extends: web\n` }, "schema", PROFILE),
      inFiles({ [PROFILE]: `${text}agent: { version: 1.2.3 }\n` }, "schema", PROFILE),
      inFiles({ [PROFILE]: `${text}<<: { extra: 1 }\n` }, "schema", PROFILE),
      inFiles({ [PROFILE]: text.replace("Example Django profile", "!include other.yaml") }, "yaml", PROFILE),
      inFiles(droplet("!include django"), "yaml", DROPLET),
      inFiles({ [DROPLET]: `${DROPLET_HEAD}!!merge <<: { monitoring: !include django }\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `${DROPLET_HEAD}!!merge <<: { monitoring: django }\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}<<: { monitoring: django }\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}!!str <<: { monitoring: django }\n` }, "yaml", DROPLET),
      inFiles(droplet("!!int django"), "yaml", DROPLET),
      // A merge anywhere in a file that has, or can obtain, a monitoring key is refused before conversion.
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}monitoring: django\n<<: { description: legacy }\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `${DROPLET_HEAD}monitoring: django\n!!merge <<: { description: legacy }\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}source: &s { monitoring: django }\n<<: *s\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}<<: { "moni\\x74oring": django }\n` }, "yaml", DROPLET),
      inFiles({ "account.yaml": `%YAML 1.1\n---\n${base["account.yaml"]}monitoring: { agent: { version: 1.2.3 } }\n<<: { description: legacy }\n` }, "yaml", "account.yaml"),
      // A monitoring key spelled so that the file text never contains the word is still caught.
      inFiles({ [DROPLET]: `${DROPLET_HEAD}"moni\\x74oring": !include django\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `${DROPLET_HEAD}!!merge <<: { "moni\\x74oring": django }\n` }, "yaml", DROPLET),
      // The opt-in is the root's own or merged keys, however they are reached: an aliased key, merge sources in
      // sequences and behind aliases, a merge inside a merge source, any key the merge tag turns into a merge.
      inFiles({ [DROPLET]: `${DROPLET_HEAD}description: &k monitoring\n*k : django\n!!merge <<: { owners: [staff] }\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}<<: [ { description: legacy }, { monitoring: django } ]\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}src: &s { monitoring: django }\n<<: [ *s ]\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}src: &s [ { monitoring: django } ]\n<<: *s\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `%YAML 1.1\n---\n${DROPLET_HEAD}<<: { <<: { monitoring: django } }\n` }, "yaml", DROPLET),
      inFiles({ [DROPLET]: `${DROPLET_HEAD}!!merge any: { monitoring: django }\n` }, "yaml", DROPLET),
      inFiles({ "account.yaml": `%YAML 1.1\n---\n${base["account.yaml"]}<<: { monitoring: { agent: { version: 1.2.3 } } }\n` }, "yaml", "account.yaml"),
      // An opted-in file takes no custom tag anywhere, not only inside the monitoring block.
      inFiles({ [DROPLET]: `${DROPLET_HEAD}monitoring: django\ndescription: !label legacy\n` }, "yaml", DROPLET),
      // Known YAML collection and scalar tags that do not produce plain JSON data.
      inFiles({ [PROFILE]: text.replace(/^checks:\n(?: .*\n)+/m, "checks: !!set { exporter: null }\n") }, "yaml", PROFILE),
      inFiles({ [PROFILE]: text.replace(/^diagnostics:\n(?: .*\n)+/m, "diagnostics: !!omap [ { host_metrics: true } ]\n") }, "yaml", PROFILE),
      inFiles({ [PROFILE]: text.replace(/^diagnostics:\n(?: .*\n)+/m, "diagnostics: !!pairs [ { host_metrics: true } ]\n") }, "yaml", PROFILE),
      inFiles({ [PROFILE]: text.replace("Example Django profile", "!!binary ZXhhbXBsZQ==") }, "yaml", PROFILE),
      inFiles({ [PROFILE]: text.replace("Example Django profile", "!!timestamp 2026-12-18") }, "yaml", PROFILE),
      inFiles({ [PROFILE]: "%YAML 1.1\n---\nname: django\nchecks: {}\ndiagnostics: 2026-12-18\nincident: { recovery_minutes: 30 }\n" }, "schema", PROFILE),
      // A tag the parser could not apply falls back to the plain text, so the warning is an error too.
      inFiles({ [PROFILE]: text.replace("name: django", "name: !!int django") }, "yaml", PROFILE),
      inFiles(droplet("!!bool django"), "yaml", DROPLET),
      inFiles(droplet("!!float django"), "yaml", DROPLET),
      inFiles(droplet("!!null django"), "yaml", DROPLET),
      inFiles({ [RELEASE]: stringify(MANIFEST).replace("version: 1.2.3", "version: !!int 1.2.3") }, "yaml", RELEASE),
      inFiles({ [RELEASE]: stringify(MANIFEST).replace("version: 1.2.3", "version: !!merge 1.2.3") }, "yaml", RELEASE),
      inFiles(droplet("{ diagnostics: !!set { exporter: null } }"), "yaml", DROPLET),
      inFiles({ "account.yaml": `${base["account.yaml"]}monitoring: !!set { agent: null }\n` }, "yaml", "account.yaml"),
      inFiles(droplet("{ agent: { url: https://binary.example.com/agent } }"), "schema", DROPLET),
      inFiles(droplet("{ agent: { version: latest } }"), "schema", DROPLET),
      inFiles(droplet("{ agent: { version: 1.2 } }"), "schema", DROPLET),
      inFiles({ "account.yaml": `${base["account.yaml"]}monitoring: { agent: { version: latest } }\n` }, "schema", "account.yaml"),
      // Names and paths: traversal, layout, duplicates, reserved words.
      inFiles(droplet("../django"), "schema", DROPLET),
      inFiles(droplet("{ profile: ../django }"), "schema", DROPLET),
      inFiles(droplet("{ profile: constructor }"), "schema", DROPLET),
      inFiles(droplet("{ workloads: [shop/../web] }"), "schema", DROPLET),
      inFiles(droplet("{ workloads: ['shop/*'] }"), "schema", DROPLET),
      inFiles(droplet("{ workloads: [constructor/web] }"), "schema", DROPLET),
      inFiles(droplet("{ workloads: [shop/web, shop/web] }"), "schema", DROPLET),
      inFiles(droplet("{ service: https://shop.example.com }"), "schema", DROPLET),
      inFiles({ "monitoring/../django.yaml": text }, "layout", "monitoring/../django.yaml"),
      inFiles({ "agent-releases/../1.2.3.yaml": stringify(MANIFEST) }, "layout", "agent-releases/../1.2.3.yaml"),
      inFiles({ "monitoring/nested/django.yaml": text }, "layout", "monitoring/nested/django.yaml"),
      inFiles({ "monitoring/django.yml": text }, "layout", "monitoring/django.yml"),
      inFiles({ "monitoring/Django.yaml": text }, "layout", "monitoring/Django.yaml"),
      inFiles({ "monitoring/__proto__.yaml": text }, "layout", "monitoring/__proto__.yaml"),
      inFiles({ "agent-releases/nested/1.2.3.yaml": stringify(MANIFEST) }, "layout", "agent-releases/nested/1.2.3.yaml"),
      inFiles({ "agent-releases/latest.yaml": stringify({ ...MANIFEST, version: "latest" }) }, "layout", "agent-releases/latest.yaml"),
      inFiles({ "agent-releases/v1.2.3.yaml": stringify(MANIFEST) }, "layout", "agent-releases/v1.2.3.yaml"),
      inFiles({ [PROFILE]: text, "monitoring/docker.yaml": text }, "file-name", "monitoring/docker.yaml"), // the django name twice
      inFiles({ [PROFILE]: text.replace("name: django", "name: constructor") }, "schema", PROFILE),
      inFiles({ "monitoring/prototype.yaml": text.replace("name: django", "name: prototype") }, "schema", "monitoring/prototype.yaml"),
      // YAML itself: duplicate keys, several documents, empty, null, alias bombs, prototype keys.
      inFiles({ [PROFILE]: `${text}name: django\n` }, "yaml", PROFILE),
      inFiles({ [PROFILE]: `${text}---\nname: django\n` }, "yaml", PROFILE),
      inFiles({ [PROFILE]: "" }, "yaml", PROFILE),
      inFiles({ [PROFILE]: "null\n" }, "schema", PROFILE),
      inFiles(droplet("null"), "schema", DROPLET),
      inFiles({ [RELEASE]: "null\n" }, "schema", RELEASE),
      inFiles({ [PROFILE]: `${text}x: &a [member]\ny: [${Array(60).fill("*a").join(", ")}]\n` }, "yaml", PROFILE),
      inFiles(droplet("{ __proto__: { polluted: true } }"), "schema", DROPLET),
      inFiles(droplet("{ diagnostics: { constructor: { prototype: {} } } }"), "schema", DROPLET),
      inFiles({ [PROFILE]: `${text}prototype: {}\n` }, "schema", PROFILE),
      // Bounds: thresholds are positive and capped, numbers are finite numbers.
      inFiles(droplet("{ checks: { flapping: { failures: 0 } } }"), "schema", DROPLET),
      inFiles(droplet("{ checks: { flapping: { failures: 1000 } } }"), "schema", DROPLET),
      inFiles(droplet("{ checks: { http_5xx: { min_ratio: 0 } } }"), "schema", DROPLET),
      inFiles(droplet("{ incident: { recovery_minutes: -5 } }"), "schema", DROPLET),
      inFiles(droplet("{ diagnostics: { traces: { slow_request_seconds: .nan } } }"), "schema", DROPLET),
      inFiles(droplet("{ diagnostics: { local_recording: { max_mb: .inf } } }"), "schema", DROPLET),
      // Release manifests: unsupported versions and malformed or missing digests.
      inFiles({ [RELEASE]: stringify({ ...MANIFEST, version: "latest" }) }, "schema", RELEASE),
      inFiles({ [RELEASE]: stringify({ ...MANIFEST, version: "1.2" }) }, "schema", RELEASE),
      inFiles({ [RELEASE]: stringify({ ...MANIFEST, version: "2.0.0" }) }, "file-name", RELEASE),
      inFiles({ [RELEASE]: stringify({ ...MANIFEST, sha256: { ...MANIFEST.sha256, "linux-amd64": "A".repeat(64) } }) }, "schema", RELEASE),
      inFiles({ [RELEASE]: stringify({ ...MANIFEST, sha256: { ...MANIFEST.sha256, "linux-amd64": "a".repeat(63) } }) }, "schema", RELEASE),
      inFiles({ [RELEASE]: stringify({ ...MANIFEST, sha256: {} }) }, "schema", RELEASE),
      inFiles({ [RELEASE]: stringify({ ...MANIFEST, sha256: { ...MANIFEST.sha256, "linux-386": "c".repeat(64) } }) }, "schema", RELEASE),
      inFiles({ [RELEASE]: stringify({ ...MANIFEST, url: "https://binary.example.com/agent" }) }, "schema", RELEASE),
      // The directory reader's filesystem protections, in the new folders.
      onDiskBad("symlink in monitoring/", { [PROFILE]: text }, (dir) => symlink(join(dir, PROFILE), join(dir, "monitoring/linked.yaml")), "layout", "monitoring/linked.yaml"),
      onDiskBad("symlink in agent-releases/", { [RELEASE]: stringify(MANIFEST) }, (dir) => symlink(join(dir, RELEASE), join(dir, "agent-releases/1.2.4.yaml")), "layout", "agent-releases/1.2.4.yaml"),
      onDiskBad("symlinked monitoring folder", {}, async (dir) => { await rm(join(dir, "monitoring"), { recursive: true }); await symlink(join(dir, "profiles"), join(dir, "monitoring")); }, "layout", "monitoring"),
      onDiskBad(
        "nested directory",
        {},
        async (dir) => {
          await mkdir(join(dir, "monitoring/nested"), { recursive: true });
          await writeFile(join(dir, "monitoring/nested/django.yaml"), text);
        },
        "layout",
        "monitoring/nested",
      ),
      onDiskBad("directory named as a release", { [RELEASE]: stringify(MANIFEST) }, async (dir) => { await mkdir(join(dir, "agent-releases/4.0.0.yaml")); }, "layout", "agent-releases/4.0.0.yaml"),
      inFiles({ [PROFILE]: `${text}# ${"é".repeat(131072)}\n` }, "layout", PROFILE),
      onDiskBad("file over 256 KiB", { [PROFILE]: `${text}# ${"é".repeat(131072)}\n` }, async () => undefined, "layout", PROFILE),
    ];

    const rejected = async ({ label, run }: Bad): Promise<boolean> => {
      const ok = await run();
      expect.soft(ok, label).toBe(true);
      return ok;
    };
    expect((await Promise.all(badInputs.map(rejected))).every(Boolean)).toBe(true);

    // Hostile keys never reach Object.prototype, and looking one up in the maps is a plain miss.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const config = loadInfraFiles(await exampleWith({ [PROFILE]: text, [RELEASE]: stringify(MANIFEST) })).config!;
    for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(Object.hasOwn(config.monitoringProfiles, key), key).toBe(false);
      expect(config.monitoringProfiles[key], key).toBeUndefined();
      expect(config.agentReleases[key], key).toBeUndefined();
    }
  });

  it("leaves legacy checkouts exactly as they were", async () => {
    const result = loadInfraFiles(await exampleWith({ "monitoring/worker.yaml": null, "workers/mail-engine.yaml": null }));
    expect(result.diagnostics).toEqual([]);
    expect(result.config!.monitoringProfiles).toEqual({});
    expect(result.config!.agentReleases).toEqual({});
  });

  it("ignores README.md and .gitkeep in the new folders, like the old ones", async () => {
    const result = loadInfraFiles(await exampleWith({ "monitoring/README.md": "# profiles", "agent-releases/.gitkeep": "" }));
    expect(result.diagnostics).toEqual([]);
  });
});

it("accepts recursive overrides without weakening complete profiles or effective settings", () => {
  const asDroplet = (monitoring: unknown) => validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["staff"], monitoring });
  expect(validateMonitoringSettings(v1.settings)).toEqual([]);
  for (const settings of v1.rejectedSettings) expect(validateMonitoringSettings(settings)).not.toEqual([]);
  const web: Settings = { checks: { brand_unreachable: { enabled: false, severity: "major" } }, diagnostics: {}, incident: { recovery_minutes: 30 } };
  expect(validateMonitoringSettings(web)).toEqual([]);
  expect(validate("monitoring", { ...web, name: "web" })).toEqual([]);
  expect(validate("monitoring", { ...web, name: "web", agent: { version: "1.2.3" } }).map((i) => i.path)).toEqual(["agent"]);
  expect(asDroplet({ checks: { flapping: { enabled: false } }, diagnostics: { traces: { slow_request_seconds: 130 } }, workloads: [] })).toEqual([]);
  expect(asDroplet({ diagnostics: { traces: { slow_request_seconds: 0 } } }).map((i) => i.path)).toEqual(["monitoring.diagnostics.traces.slow_request_seconds"]);
  expect(validateMonitoringSettings({ ...web, incident: { recovery_minutes: Number.MAX_SAFE_INTEGER } }).map((i) => i.path)).toEqual(["incident.recovery_minutes"]);
});

it("requires plain JSON in monitoring data supplied directly", () => {
  const checks = new Set(["exporter"]);
  expect(validateMonitoringSettings({ checks, diagnostics: {}, incident: { recovery_minutes: 30 } }).map((i) => i.path)).toEqual(["checks"]);
  const result = dropletFromData({
    name: "x.example.com",
    repo: "https://github.com/example-org/app",
    env: "prod",
    ssh: ["staff"],
    monitoring: { diagnostics: new Map([["exporter", "synthetic"]]) },
  });
  expect(result.file).toBeUndefined();
  expect(result.diagnostics).toEqual([expect.objectContaining({ code: "schema", path: "monitoring.diagnostics" })]);
  const asWorker = (monitoring: unknown) => validate("worker", { name: "mail-engine", repo: "https://github.com/example-org/app", owners: ["admins"], monitoring }).map((i) => i.path);
  expect(asWorker({ checks: new Map([["exporter", "synthetic"]]) })).toEqual(["monitoring.checks"]);
});

it("takes a profile name as shorthand, and no other scalar", () => {
  const asDroplet = (monitoring: unknown) => validate("droplet", { name: "x.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["staff"], monitoring });
  expect(asDroplet("django")).toEqual([]);
  expect(asDroplet({ profile: "django" })).toEqual([]);
  for (const bad of ["", "Django", "../django", "a/b", "constructor", "x".repeat(64), 7, true, [], ["django"]]) expect(asDroplet(bad), JSON.stringify(bad)).not.toEqual([]);
});

it("validates closed v1 observations and limits the agent to heartbeat and host", () => {
  for (const { agent, event } of v1.events.accepted) {
    expect(validate("monitoring-event", event), event.id).toEqual([]);
    expect(validateAgentObservation(event).length === 0, event.id).toBe(agent);
  }
  for (const { name, event } of v1.events.rejected) {
    expect(validate("monitoring-event", event), name).not.toEqual([]);
    expect(validateAgentObservation(event), name).not.toEqual([]);
  }
});

it("supplies independently derived canonical JSON hash goldens for the other runtimes", () => {
  function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
    }
    return value;
  }
  for (const { input, configHash } of v1.hashCases) {
    expect(validateMonitoringSettings(input.settings)).toEqual([]);
    expect(createHash("sha256").update(JSON.stringify(canonical(input)), "utf8").digest("hex")).toBe(configHash);
  }
  expect(v1.events.accepted[0]!.event.payload.configHash).toBe(v1.hashCases[0]!.configHash);
});

describe("account monitoring.worker", () => {
  const account = async (monitoring: string) => `${(await exampleWith({}))["account.yaml"]}\nmonitoring:\n${monitoring}`;
  const accountIssues = async (monitoring: string) => validate("account", parseYaml(await account(monitoring)));

  it("accepts monitoring.worker.hostname", async () => {
    const files = await exampleWith({});
    files["account.yaml"] = await account("  agent: { version: 1.2.3 }\n  worker: { hostname: monitor.example.com }\n");
    const result = loadInfraFiles(files);
    expect(result.diagnostics).toEqual([]);
    expect(result.config!.account.monitoring).toEqual({ agent: { version: "1.2.3" }, worker: { hostname: "monitor.example.com" } });
  });

  it("rejects an uppercase or scheme-prefixed hostname", async () => {
    for (const hostname of ["Monitor.example.com", "https://monitor.example.com", "monitor.example.com/path", "203.0.113.7"]) {
      expect(await accountIssues(`  agent: { version: 1.2.3 }\n  worker: { hostname: "${hostname}" }\n`), hostname).not.toEqual([]);
    }
  });

  it("rejects unknown keys under worker and a worker without a hostname", async () => {
    expect(await accountIssues("  agent: { version: 1.2.3 }\n  worker: { hostname: monitor.example.com, port: 443 }\n")).not.toEqual([]);
    expect(await accountIssues("  agent: { version: 1.2.3 }\n  worker: {}\n")).not.toEqual([]);
  });

  it("monitoringWorkerOrigin returns the https origin, or nothing without a worker", async () => {
    const { config } = loadInfraFiles(await exampleWith({}));
    const base = config!.account;
    expect(monitoringWorkerOrigin(base)).toBeUndefined();
    expect(monitoringWorkerOrigin({ ...base, monitoring: { agent: { version: "1.2.3" } } })).toBeUndefined();
    expect(monitoringWorkerOrigin({ ...base, monitoring: { agent: { version: "1.2.3" }, worker: { hostname: "monitor.example.com" } } })).toBe("https://monitor.example.com");
  });
});
