// The whole in-memory OneUptime for end-to-end tests: severities and monitors (fake-oneuptime.ts)
// and members, invites, on-call policies, rules and rule users (fake-policies-members.ts), behind
// one fetch. People and policy paths go to the second fake; everything else to the first. Fake data only.

import { buildDesired } from "../../src/core/desired.js";
import type { FetchFn } from "../../src/core/http.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { EDGE_PROFILE, exampleFiles, observedDroplet } from "../helpers.js";
import { fakeOneUptime } from "./fake-oneuptime.js";
import { fakePeople } from "./fake-policies-members.js";

/** One service and an ownerless linked worker. */
export async function desiredService(mode: "shadow" | "live" = "shadow") {
  const { config, diagnostics } = loadInfraFiles({
    "account.yaml": (await exampleFiles())["account.yaml"]!,
    "monitoring/web.yaml": EDGE_PROFILE,
    "droplets/shop.example.com.yaml": `name: shop.example.com
repo: https://github.com/example-org/app
env: prod
ssh: [admins]
owners: [shop-team]
swarm: { cluster: jobs, role: manager }
web: { access: { '/': [everyone] } }
monitoring: { profile: web, mode: ${mode} }`,
    "droplets/worker.example.com.yaml": `name: worker.example.com
repo: https://github.com/example-org/app
env: prod
ssh: [admins]
swarm: { cluster: jobs, role: worker }
monitoring: { profile: web, service: shop.example.com, mode: ${mode}, workloads: [shop/tasks] }`,
  });
  if (!config) throw new Error(JSON.stringify(diagnostics));
  const d = buildDesired(config, config.droplets.map(({ file }) => observedDroplet(file.name)));
  if (d.droplets.some((node) => !node.monitoring)) throw new Error("unresolved monitoring fixture");
  return d;
}

export function fakeOneUptimeAll() {
  const monitors = fakeOneUptime();
  const people = fakePeople();
  /** Every request, in order: method and path (without /api). */
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const fetch: FetchFn = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/api/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (/^\/(team-member|on-call-duty-policy)/.test(path)) return people.fetch(input, init);
    return monitors.fetch(input, init);
  };
  /** Requests that write (anything but a GET or a get-list read). */
  const writes = () => calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/get-list"));
  return { fetch, calls, writes, monitors, people };
}
