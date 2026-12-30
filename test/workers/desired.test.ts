import { describe, expect, it } from "vitest";
import { KNOWN_AFTER_CREATE } from "../../src/core/constants.js";
import { buildDesired } from "../../src/core/desired.js";
import type { InfraConfig, WorkerFile } from "../../src/core/model.js";
import { peopleSetId } from "../../src/core/naming.js";
import { freezeOps } from "../../src/engine.js";
import { isFrozenReport } from "../../src/output/common.js";
import { desiredWorkers, resolveWorkerWho } from "../../src/workers/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { workerHostnames } from "../../src/monitoring/resolve.js";
import { exampleFiles, observedDroplet } from "../helpers.js";

const base: InfraConfig = (await loadInfraFiles(await exampleFiles())).config!;

const worker = (over: Partial<WorkerFile> = {}): WorkerFile => ({
  name: "site-web",
  repo: "https://github.com/example-org/app",
  owners: ["admins"],
  proxies: [], hostnames: ["www.example.com"],
  access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }] }],
  frozen: false,
  ...over,
});
const configWith = (...files: WorkerFile[]): InfraConfig => ({ ...base, workers: files.map((file) => ({ file, source: `workers/${file.name}.yaml` })) });

describe("desiredWorkers", () => {
  it("each hostname uses only its best block", () => {
    const [w] = desiredWorkers(configWith(worker({
      hostnames: ["www.example.com", "qa.example.com"],
      access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }, { path: "/ops", who: ["staff"] }] },
               { pattern: "qa.example.com", rules: [{ path: "/", who: ["staff"] }] }] })));
    expect(w!.hosts.map((h) => [h.hostname, h.access.map((a) => a.norm)])).toEqual([["www.example.com", ["", "/ops"]], ["qa.example.com", [""]]]);
  });

  it("carries the name, source, frozen and each hostname's zone and parsed rules", () => {
    expect(desiredWorkers(configWith(worker({ frozen: true })))).toEqual([
      {
        name: "site-web",
        source: "workers/site-web.yaml",
        frozen: true,
        hosts: [{ hostname: "www.example.com", zone: "example.com", role: "main", path: "hostnames[0]", access: [{ path: "/", norm: "", who: [{ kind: "everyone" }], everyone: true, needsLogin: false }] }],
        ownerEmails: ["admin@example.com", "ops@example.com"],
        ownerSetId: peopleSetId(["admin@example.com", "ops@example.com"]),
      },
    ]);
  });

  describe("a file with hostname", () => {
    const names = (config: InfraConfig, name = "site-web") => desiredWorkers(config).find((w) => w.name === name)!.hosts.map((h) => [h.role, h.hostname, !!h.implied]);
    const main = worker({ hostname: "www.example.com", hostnames: [], proxies: ["config.example.net"] });

    it("stands for its address, the bare name and the proxies", () => {
      expect(names(configWith(main))).toEqual([["main", "www.example.com", false], ["sibling", "example.com", true], ["proxy", "config.example.net", false]]);
    });

    it("has a staging, which an old file hasn't; the operator tokens never go to either's names", () => {
      const file = worker({ hostname: "www.example.com", hostnames: [], staging: { tokens: ["etl"], public_paths: ["/.well-known/x"] } });
      expect(desiredWorkers(configWith(file))[0]!.staging).toEqual({ worker: "site-web-staging", host: "staging.example.com", zone: "example.com", tokens: ["etl"], publicPaths: ["/.well-known/x"] });
      expect(desiredWorkers(configWith(worker()))[0]).not.toHaveProperty("staging");
      const names = ["www.example.com", "example.com", "staging.example.com"];
      expect(workerHostnames(buildDesired(configWith(file), []))).toEqual(names);
      const removed = buildDesired(configWith(), []);
      removed.baseWorkers = configWith(file).workers;
      expect(workerHostnames(removed)).toEqual(names);
    });

    it("leaves the implied name to any other file that claims it", () => {
      const other = worker({ name: "zz-other", hostnames: ["example.com"] });
      expect(names(configWith(main, other)).map((n) => n[1])).not.toContain("example.com");
      expect(names(configWith(main, other), "zz-other").map((n) => n[1])).toEqual(["example.com"]);
      const [droplet] = base.droplets;
      const claimed = { ...configWith(main), droplets: [{ ...droplet!, file: { ...droplet!.file, name: "example.com" } }] };
      expect(names(claimed).map((n) => n[1])).not.toContain("example.com");
      const monitored = structuredClone(configWith(main));
      monitored.account.monitoring = { ...monitored.account.monitoring, worker: { hostname: "example.com" } } as InfraConfig["account"]["monitoring"];
      expect(names(monitored).map((n) => n[1])).not.toContain("example.com");
    });

    it("gives the implied name its address's rules, or those of a pattern that is exactly it", () => {
      const rule = (who: string) => [{ path: "/", who: [who] }];
      const open = (access: WorkerFile["access"]) => desiredWorkers(configWith(worker({ hostname: "www.example.com", hostnames: [], access })))[0]!.hosts.map((h) => [h.hostname, h.access[0]!.everyone]);
      const staff = { pattern: "www.example.com", rules: rule("staff") }, all = { pattern: "*", rules: rule("everyone") };
      expect(open([staff])).toEqual([["www.example.com", false], ["example.com", false]]);
      // A wide pattern meant for the proxies must not open on the bare name what the address keeps closed.
      expect(open([all, staff])).toEqual([["www.example.com", false], ["example.com", false]]);
      expect(open([staff, { pattern: "example.com", rules: rule("everyone") }])).toEqual([["www.example.com", false], ["example.com", true]]);
    });
  });

  it("leaves out a hostname outside every zone or without a pattern (offline errors), and keeps the Worker", () => {
    const config = configWith(worker({
      // example.net is made to be outside every zone here; other.example.com has no pattern.
      hostnames: ["www.example.net", "other.example.com", "www.example.com"],
      access: [
        { pattern: "www.example.com", rules: [{ path: "/", who: ["staff"] }] },
        { pattern: "*.example.net", rules: [{ path: "/", who: ["staff"] }] },
      ],
    }));
    const [w] = desiredWorkers({ ...config, account: { ...config.account, cloudflare: { ...config.account.cloudflare, zones: ["example.com"] } } });
    expect(w!.hosts.map((h) => h.hostname)).toEqual(["www.example.com"]);
    expect(desiredWorkers(configWith(worker({ hostnames: [], access: [] })))[0]!.hosts).toEqual([]);
  });

  it("is part of the desired state", () => {
    const d = buildDesired(configWith(worker()), []);
    expect(d.workers.map((w) => w.name)).toEqual(["site-web"]);
    expect(d.baseWorkers).toBeUndefined();
  });
});

describe("resolveWorkerWho", () => {
  const observed = [
    observedDroplet("shop.example.com", { id: 1, publicIpv4: "203.0.113.7", publicIpv6: "2001:db8:0:0:0:0:0:7" }),
    observedDroplet("db.example.com", { id: 2, publicIpv4: undefined }),
    observedDroplet("tools.example.net", { id: 3 }),
    observedDroplet("tools.example.net", { id: 4 }),
  ];
  const desired = buildDesired(configWith(), observed);
  const account = desired.account;
  const tokens = Object.keys(account.cloudflare.service_tokens);
  const resolve = (...who: string[]) =>
    resolveWorkerWho(desired, desiredWorkers(configWith(worker({ access: [{ pattern: "*", rules: [{ path: "/", who }] }] })))[0]!.hosts[0]!.access[0]!);
  const nobody = { everyone: false, staff: false, emails: [], ips: [], tokenIds: [] };

  it("resolves groups, emails, address ranges and tokens", () => {
    expect(resolve("everyone")).toEqual({ who: { ...nobody, everyone: true }, pending: false });
    const group = Object.keys(account.groups)[0]!;
    const emails = [...new Set([...account.groups[group]!, "Z@example.com"].map((e) => e.toLowerCase()))].sort();
    expect(resolve("staff", group, "Z@example.com", "ip:198.51.100.9", `token:${tokens[0]}`)).toEqual({
      who: { ...nobody, staff: true, emails, ips: ["198.51.100.9/32"], tokenIds: [account.cloudflare.service_tokens[tokens[0]!]!.toLowerCase()] },
      pending: false,
    });
  });

  it("turns a droplet caller into its public addresses", () => {
    expect(resolve("droplet:shop.example.com")).toEqual({ who: { ...nobody, ips: ["2001:db8::7/128", "203.0.113.7/32"].sort() }, pending: false });
  });

  it("is pending while a droplet caller is still to be created", () => {
    expect(resolve("droplet:staging-shop.example.com")).toEqual({ who: { ...nobody, ips: [KNOWN_AFTER_CREATE] }, pending: true });
  });

  it.each([
    ["token:no-such-token", "no-such-token"],
    ["token:constructor", "constructor"],
    ["droplet:db.example.com", "public IPv4"],
    ["droplet:worker.example.com", "worker.example.com has no public address (its droplet does not exist)"],
    ["droplet:tools.example.net", "several droplets"],
    ["droplet:nofile.example.com", "no droplet file"],
  ])("reports %s as a problem rather than leaving it out", (who, text) => {
    const out = resolve("staff", who);
    expect(out).not.toHaveProperty("who");
    expect((out as { problem: string }).problem).toContain(text);
  });
});

describe("freezeOps: frozen Workers", () => {
  const op = { provider: "cloudflare", module: "workers", kind: "worker-domain", key: "www.example.com", action: "create", before: null, after: {}, reason: "r", worker: "site-web" } as const;
  const plan = (o: object) => ({ module: "workers" as const, ops: [{ ...op, ...o }], unchanged: 0, diagnostics: [] });

  it("a frozen Worker's changes become reports", () => {
    const [out] = freezeOps(plan({}), new Set(), new Set(["site-web"])).ops;
    expect(out).toMatchObject({ action: "report", reason: "frozen Worker, would create: r" });
    expect(isFrozenReport(out!)).toBe(true);
  });

  it("an op of a Worker follows the Worker rule only, with no exception", () => {
    const droplets = new Set(["db.example.com"]);
    expect(freezeOps(plan({ droplet: "db.example.com" }), droplets, new Set()).ops[0]).toMatchObject({ action: "create", reason: "r" });
    const ssh = plan({ kind: "access-app", action: "update", appliesWhenFrozen: true });
    expect(freezeOps(ssh, droplets, new Set(["site-web"])).ops[0]).toMatchObject({ action: "report", reason: "frozen Worker, would update: r" });
  });
});
