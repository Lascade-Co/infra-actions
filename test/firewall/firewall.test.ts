// Fake data only: example.com names, RFC 5737 / 10.0.0.x addresses, invented firewall names.

import { describe, expect, it } from "vitest";
import { KNOWN_AFTER_CREATE } from "../../src/core/constants.js";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { ObservedDroplet } from "../../src/core/observed.js";
import type { RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import {
  firewallRules,
  observeFirewalls,
  sourceText,
} from "../../src/firewall/index.js";
import { exampleWith, observedDroplet } from "../helpers.js";

const EXISTING: ObservedDroplet[] = [
  observedDroplet("db.example.com", { id: 1, privateIpv4: "10.0.0.11", publicIpv4: "203.0.113.11", tags: ["old-db"] }),
  observedDroplet("shop.example.com", { id: 2, privateIpv4: "10.0.0.12", publicIpv4: "203.0.113.12", tags: ["old-web", "env-prod"] }),
  observedDroplet("worker.example.com", { id: 3, privateIpv4: "10.0.0.13", publicIpv4: "203.0.113.13", tags: ["old-web"] }),
  observedDroplet("tools.example.net", { id: 4, region: "blr1", privateIpv4: "10.0.0.14", publicIpv4: "198.51.100.14" }),
  observedDroplet("legacy-box", { id: 9, privateIpv4: "10.0.0.19", tags: ["old-web"] }),
];

async function desired(changes: Record<string, string | null> = {}, observed = EXISTING): Promise<DesiredState> {
  const r = loadInfraFiles(await exampleWith(changes));
  if (!r.config) throw new Error(`fixture does not load: ${JSON.stringify(r.diagnostics)}`);
  return buildDesired(r.config, observed);
}

const short = (rs: ReturnType<typeof firewallRules>["rules"]) => rs.map((r) => `${r.droplet} ${r.protocol}/${r.ports} ${sourceText(r.source)} ${r.origin}${r.crossRegion ? " cross" : ""}`);

describe("firewallRules", () => {
  it("derives allow.droplet (private IP in-region), allow.ip and swarm all-pairs rules", async () => {
    const { rules, diagnostics } = firewallRules(await desired());
    expect(diagnostics).toEqual([]);
    expect(short(rules)).toEqual([
      "db.example.com tcp/5432 10.0.0.12/32 allow.droplet",
      "db.example.com tcp/5432 10.0.0.13/32 allow.droplet",
      "db.example.com tcp/9000-9001 10.0.0.13/32 allow.droplet",
      "db.example.com tcp/5432 192.0.2.10/32 allow.ip",
      "shop.example.com tcp/8080 10.0.0.13/32 allow.droplet",
      // worker-2 is still to be created: its private IP is known after create.
      `worker-2.example.com tcp/7946 10.0.0.13/32 swarm`,
      `worker-2.example.com udp/7946 10.0.0.13/32 swarm`,
      `worker-2.example.com udp/4789 10.0.0.13/32 swarm`,
      `worker.example.com tcp/2377 worker-2.example.com private IP ${KNOWN_AFTER_CREATE} swarm`,
      `worker.example.com tcp/7946 worker-2.example.com private IP ${KNOWN_AFTER_CREATE} swarm`,
      `worker.example.com udp/7946 worker-2.example.com private IP ${KNOWN_AFTER_CREATE} swarm`,
      `worker.example.com udp/4789 worker-2.example.com private IP ${KNOWN_AFTER_CREATE} swarm`,
    ]);
    expect(rules.find((r) => r.origin === "allow.ip")!.note).toBe("office backup box with a fixed address and no cloudflared");
  });

  it("uses the caller's public IP across regions and flags it", async () => {
    const { rules } = firewallRules(
      await desired({ "droplets/db.example.com.yaml": "name: db.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nallow:\n  droplet:\n    - from: tools.example.net\n      ports: [5432/tcp]\n" }),
    );
    expect(rules.filter((r) => r.droplet === "db.example.com")).toEqual([
      {
        droplet: "db.example.com",
        protocol: "tcp",
        ports: "5432",
        source: { kind: "droplet", name: "tools.example.net", address: "198.51.100.14", addressKind: "public" },
        origin: "allow.droplet",
        crossRegion: true,
      },
    ]);
  });

  it("warns once per cluster that ESP can't be expressed, and makes no rule for it", async () => {
    const { rules, diagnostics } = firewallRules(
      await desired({
        "droplets/worker.example.com.yaml": "name: worker.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nenv: prod\nswarm:\n  cluster: jobs\n  role: manager\n  encrypted_overlay: true\n",
        "droplets/worker-2.example.com.yaml": "name: worker-2.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nprofile: ubuntu-4\nenv: prod\nswarm:\n  cluster: jobs\n  encrypted_overlay: true\n",
      }),
    );
    expect(diagnostics.map((d) => [d.level, d.code, d.file, d.path])).toEqual([["warning", "swarm-esp", "droplets/worker-2.example.com.yaml", "swarm.encrypted_overlay"]]);
    expect(diagnostics[0]!.message).toContain("ESP (IP protocol 50)");
    expect(rules.every((r) => r.protocol === "tcp" || r.protocol === "udp")).toBe(true);
  });

  it("keeps a rule implied by both swarm and allow.droplet once", async () => {
    const { rules } = firewallRules(
      await desired({
        "droplets/worker.example.com.yaml": "name: worker.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nenv: prod\nswarm:\n  cluster: jobs\n  role: manager\n",
        "droplets/worker-2.example.com.yaml":
          "name: worker-2.example.com\nrepo: https://github.com/example-org/app\nssh: [admins]\nprofile: ubuntu-4\nenv: prod\nswarm:\n  cluster: jobs\nallow:\n  droplet:\n    - from: worker.example.com\n      ports: [7946/tcp]\n      note: gossip\n",
      }),
    );
    const gossip = rules.filter((r) => r.droplet === "worker-2.example.com" && r.protocol === "tcp" && r.ports === "7946");
    expect(gossip).toHaveLength(1);
    expect(gossip[0]!.origin).toBe("allow.droplet");
  });

  it("never throws: skips unknown callers and droplets that are missing", async () => {
    const d = await desired(
      { "droplets/db.example.com.yaml": "name: db.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nallow:\n  droplet:\n    - from: ghost.example.com\n      ports: [5432/tcp]\n    - from: shop.example.com\n      ports: [5432/tcp]\n" },
      EXISTING.filter((x) => x.name !== "shop.example.com"),
    );
    // shop is missing (no droplet, no profile); ghost has no file. Neither yields a rule; shop's own rules are gone too.
    expect(short(firewallRules(d).rules).filter((r) => r.startsWith("db.") || r.startsWith("shop."))).toEqual([]);
  });
});

describe("observeFirewalls", () => {
  const ctx = (fetch: RunContext["fetch"], env: Record<string, string> = { DO_TOKEN: "do-test-token-0001" }, mode: RunContext["mode"] = "check"): RunContext => ({
      mode,
      account: undefined as unknown as RunContext["account"],
      secrets: new Secrets(env),
      fetch,
      allowWrites: mode === "apply",
      now: () => new Date(0),
      sleep: async () => {},
  });
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

  it("reads every page with GET and the DO token", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const pages = [
      { firewalls: [{ id: "a", name: "fw-a", droplet_ids: [1], tags: [], inbound_rules: [{ protocol: "tcp", ports: "22", sources: { addresses: ["192.0.2.1"] } }], outbound_rules: [] }], links: { pages: { next: "p2" } } },
      { firewalls: [{ id: "b", name: "fw-b", tags: ["old-web"] }], links: { pages: {} } },
    ];
    const res = await observeFirewalls(
      ctx(async (url, init) => {
        calls.push({ url, ...(init ? { init } : {}) });
        return json(pages[calls.length - 1]);
      }, undefined, "apply"),
    );
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.digitalocean.com/v2/firewalls?page=1&per_page=200",
      "https://api.digitalocean.com/v2/firewalls?page=2&per_page=200",
    ]);
    expect(calls.every((c) => c.init?.method === "GET")).toBe(true);
    expect((calls[0]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer do-test-token-0001");
    expect(res.firewalls.map((f) => f.name)).toEqual(["fw-a", "fw-b"]);
    expect(res.firewalls[1]).toEqual({ id: "b", name: "fw-b", droplet_ids: [], tags: ["old-web"], inbound_rules: [], outbound_rules: [] });
  });

  it("needs DO_TOKEN and stops after a bounded number of pages", async () => {
    await expect(observeFirewalls(ctx(async () => json({ firewalls: [] }), {}))).rejects.toThrow("DO_TOKEN is not set");
    let n = 0;
    await expect(
      observeFirewalls(
        ctx(async () => {
          n++;
          return json({ firewalls: [], links: { pages: { next: "more" } } });
        }),
      ),
    ).rejects.toThrow("more than 50 pages");
    expect(n).toBe(50);
  });

  it("surfaces API errors without the token", async () => {
    const err = await observeFirewalls(ctx(async () => new Response(JSON.stringify({ message: "Unable to authenticate you" }), { status: 401 }))).catch((e: Error) => e);
    expect(String(err)).toContain("digitalocean GET /v2/firewalls: HTTP 401");
    expect(String(err)).not.toContain("do-test-token-0001");
  });
});
