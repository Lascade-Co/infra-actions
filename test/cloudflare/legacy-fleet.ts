// A realistic legacy fleet with zero monitoring opt-ins, for the parity test in
// legacy-parity.test.ts. Synthetic only: example.com/.net/.org names, 10.0.x.x addresses and
// placeholder ids. It takes its harness (fake account, droplet helper, run) as a parameter so the
// same scenario can also run against the pre-branch reconciler that produced the golden output.

/** The parts of test/cloudflare/fake.ts the scenario uses (structural, so either version fits). */
export interface FleetHarness {
  FakeCloudflare: new () => any;
  droplet: (id: number, name: string, region: string, ip: string | null, tags?: string[]) => any;
  testAccount: () => any;
  run: (f: any, opts?: { account?: any; apply?: boolean }) => Promise<{
    plan: { ops: unknown[]; diagnostics: unknown[] };
    result: { applied: unknown[]; failed: unknown[]; skipped: unknown[] };
  }>;
}

const UPTIME_TOKEN = "00000000-0000-4000-8000-000000000105";
const ETL_TOKEN = "00000000-0000-4000-8000-000000000104";
export const R_PROBE = "00000000-0000-4000-8000-0000000002a1";
export const R_VENDOR = "00000000-0000-4000-8000-0000000002a2";
const DEV = "dev@example.com";

/** What Cloudflare's public Access policy schema adds to a stored policy (synthetic values). */
const meta = () => ({
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  approval_required: false,
  isolation_required: false,
  purpose_justification_required: false,
  exclude: [] as unknown[],
  require: [] as unknown[],
});
const shared = (id: string, name: string, tokenId: string) => ({
  ...meta(), id, name, decision: "non_identity", include: [{ service_token: { token_id: tokenId } }], reusable: true, app_count: 4,
});

/** Run the fleet's second plan+apply; return ops, diagnostics, apply outcome and writes with ids normalized. */
export async function legacyFleet(h: FleetHarness, opts: { frozenLink?: boolean } = {}): Promise<unknown> {
  const f = new h.FakeCloudflare();
  const account = h.testAccount();
  account.groups = { ...account.groups, devs: [DEV] };
  f.droplets = [
    h.droplet(11, "web1.example.com", "nyc1", "10.0.0.11", ["env-prod"]),
    h.droplet(12, "api.example.net", "blr1", "10.0.1.12", ["env-staging", "ci-deploy"]),
    h.droplet(13, "tools.example.org", "blr1", "10.0.1.13", ["env-internal"]),
    h.droplet(14, "old.example.com", "nyc1", "10.0.0.14", ["env-prod"]),
    h.droplet(15, "frozen.example.net", "nyc1", "10.0.0.15", ["env-prod"]),
    h.droplet(16, "quiet.example.org", "nyc1", "10.0.0.16", ["env-prod"]),
  ];
  const first = await h.run(f, { account });
  if (first.result.failed.length) throw new Error("fleet setup failed");

  // Out-of-band, account-level Service Auth policies, expanded on the apps as the API returns them.
  f.reusablePolicies[R_PROBE] = shared(R_PROBE, "uptime probe", UPTIME_TOKEN);
  f.reusablePolicies[R_VENDOR] = shared(R_VENDOR, "vendor maintenance", ETL_TOKEN);
  const app = (host: string) => f.apps.find((a: any) => a.domain === host)!;
  for (const a of f.apps) a.policies = (a.policies ?? []).map((p: any) => ({ ...meta(), ...p }));
  const attach = (host: string, id: string) => {
    const a = app(host);
    a.policies.push({ ...structuredClone(f.reusablePolicies[id]), precedence: a.policies.length + 1 });
  };
  // A reusable non-human link and nothing else changed.
  attach("ssh-web1.example.com", R_PROBE);
  // A Service Auth policy not named ci-deploy, inline, beside the CI one.
  const api = app("ssh-api.example.net");
  api.policies.push({ ...meta(), id: "pol-manual-etl", name: "manual etl access", decision: "non_identity",
    include: [{ service_token: { token_id: ETL_TOKEN } }], precedence: api.policies.length + 1 });
  // A reusable non-human link plus an ordinary people change.
  attach("ssh-tools.example.org", R_VENDOR);
  f.ssh["tools.example.org"] = ["admins", "devs"];
  // A retired droplet whose ssh- app carries a reusable non-human link.
  attach("ssh-old.example.com", R_PROBE);
  f.droplets = f.droplets.filter((d: any) => d.name !== "old.example.com");
  // A frozen droplet with a people change (only its ssh list applies).
  f.frozen.add("frozen.example.net");
  f.ssh["frozen.example.net"] = ["admins", "devs"];
  if (opts.frozenLink) attach("ssh-frozen.example.net", R_PROBE);
  // An untouched droplet carrying only API metadata: must stay a no-op.

  f.calls = [];
  const r = await h.run(f, { account });
  const writes = f.calls.filter((c: any) => c.method !== "GET").map(({ method, path, body }: any) => ({ method, path, body }));
  return normalize({ ops: r.plan.ops, diagnostics: r.plan.diagnostics, applied: r.result.applied.length, failed: r.result.failed, skipped: r.result.skipped, writes });
}

/** The fake's ids come from a module-global counter; rename them by first appearance. */
function normalize(x: unknown): unknown {
  const names = new Map<string, string>();
  const text = JSON.stringify(x).replace(/\b(pol|app|target|dns|rule|ruleset)-\d{4}\b/g, (id, kind: string) => {
    if (!names.has(id)) names.set(id, `${kind}#${names.size + 1}`);
    return names.get(id)!;
  });
  return JSON.parse(text);
}
