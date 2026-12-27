// One made-up change of every kind the plan page draws. Every name, address and id is fake.
import { KNOWN_AFTER_CREATE as K } from "../../src/core/constants.js";
import type { PlanOp } from "../../src/core/plan.js";
import { newReport, type ReportNames, type RunReport } from "../../src/core/report.js";
import type { MonitoringDelta } from "../../src/monitoring/preview.js";
import { op } from "./fixtures.js";

const T = "00000000-0000-4000-8000-000000000001";
export const TOKEN = "00000000-0000-4000-8000-0000000000aa";
const mail = (name: string) => `${name}@example.com`;
const allow = (...names: string[]) => ({ name: "infra-sync: people", decision: "allow", include: names.map((x) => ({ email: { email: mail(x) } })) });
export const bypass = { name: "infra-sync: web exception", decision: "bypass", include: [{ everyone: {} }] };
export const app = (...policies: object[]) => ({ type: "self_hosted", policies }) as PlanOp["after"];
export const people = (...names: string[]) => app(allow(...names));
const tcp = (ports: string, ...hosts: number[]) => ({ protocol: "tcp", ports, sources: { addresses: hosts.map((h) => `10.0.0.${h}/32`) } });
export const firewall = (rules: object[], ids: Array<number | string> = [12]) => ({ name: "infra-db.example.com", tags: [], droplet_ids: ids, outbound_rules: [], inbound_rules: rules }) as PlanOp["after"];
export { tcp };

export const NAMES: ReportNames = {
  droplets: [["shop", 11], ["db", 12], ["worker", 13], ["tools", 14], ["cache", 15]].map(([name, n]) => ({ name: `${name}.example.com`, id: Number(n), privateIp: `10.0.0.${n}`, publicIp: `203.0.113.${n}` })),
  tokens: { [TOKEN]: "deploy" },
};

export const CHANGES = {
  route: op({ kind: "tunnel-ingress", key: `${T} old-shop.example.net`, action: "delete", before: { rules: [{ hostname: "old-shop.example.net", service: "http://10.0.0.11:80" }] }, after: null, reason: "no droplet file wants the route old-shop.example.net any more" }),
  dns: op({ kind: "dns-record", key: "CNAME old-shop.example.net", action: "delete", before: { content: `${T}.cfargotunnel.com` }, after: null, reason: "no droplet file has this site hostname any more" }),
  login: op({ kind: "access-app", key: "old-shop.example.net/admin", action: "delete", before: people("asha"), after: null, reason: "no droplet file has this site hostname any more" }),
  target: op({
    kind: "infra-target", key: "db.example.com", action: "update", droplet: "db.example.com", reason: "the droplet's SSH access set changed",
    before: { tags: { "ssh-access": "1a2b3c4d5e6f" } }, after: { tags: { "ssh-access": "3fa9c1d2e4b5" } },
    sshAccess: { before: { emails: ["asha", "ben", "chris"].map(mail), usernames: ["ubuntu"] }, after: { emails: ["asha", "chris", "dana"].map(mail), usernames: ["ubuntu"] } },
  }),
  sshApp: op({ kind: "infra-app", key: "infra-sync: SSH 3fa9c1d2e4b5", reason: "SSH access set on db.example.com", after: people("asha", "chris", "dana") }),
  open: op({ kind: "access-app", key: "shop.example.com/webhooks/refunds", droplet: "shop.example.com", reason: "web.access: the path is open without a login", after: app(bypass) }),
  firewall: op({
    provider: "digitalocean", module: "firewall", kind: "firewall", key: "infra-db.example.com", action: "update", droplet: "db.example.com", reason: "reconcile the exclusive managed firewall",
    before: firewall([tcp("22", 15), tcp("5432", 11, 13, 14)]), after: firewall([tcp("22", 15), { protocol: "tcp", ports: "5432", sources: { addresses: ["10.0.0.11/32", "10.0.0.13/32", `worker-3.example.com private IP ${K}`] } }]),
  }),
  droplet: op({ provider: "digitalocean", module: "droplets", kind: "droplet", key: "worker-3.example.com", droplet: "worker-3.example.com", after: { region: "blr1", size: "s-2vcpu-4gb", image: "ubuntu-24-04-x64" }, reason: "new droplet from profile ubuntu-4" }),
  vpc: op({ kind: "dns-record", key: "A vpc-worker-3.example.com", droplet: "worker-3.example.com", after: { content: K }, reason: "private name", pending: true }),
  newTarget: op({
    kind: "infra-target", key: "worker-3.example.com", droplet: "worker-3.example.com", after: { hostname: "worker-3.example.com", tags: { "ssh-access": "7c8d9e0f1a2b" } }, reason: "SSH target for a managed droplet", pending: true,
    sshAccess: { before: { emails: [], usernames: [] }, after: { emails: ["asha", "chris"].map(mail), usernames: ["ubuntu"] } },
  }),
  sshConfig: op({ provider: "github", module: "sshconfig", kind: "ssh-config", key: "example-org/infra@ssh-config:ssh_config", action: "update", before: { hosts: 12 }, after: { hosts: 13, added: ["worker-3.example.com"], removed: [] }, reason: "the ssh config is out of date (1 added)" }),
  checks: op({ provider: "monitoring", module: "monitoring", kind: "monitoring-worker", key: "shop.example.com", action: "update", after: null, reason: "deploy the reviewed Worker change" }),
  onCall: op({
    provider: "oneuptime", module: "oneuptime", kind: "on-call-policy", key: "c0c1c2c3c4c5:major", action: "update", reason: "rule 1 differ from the owner set of db.example.com",
    before: { rules: [{ order: 1, users: [mail("ben")], escalateAfterInMinutes: 30 }, { order: 2, users: [mail("asha")] }] }, after: { rules: [{ order: 1, users: [mail("dana")], escalateAfterInMinutes: 30 }, { order: 2, users: [mail("asha")] }] },
  }),
} satisfies Record<string, PlanOp>;

export const delta = (over: Partial<MonitoringDelta> = {}): MonitoringDelta => ({
  node: "shop.example.com", service: "shop.example.com", oldService: "shop.example.com", kind: "changed", changedPaths: [], settings: {}, oldMode: "live", newMode: "live",
  installer: "unchanged", pending: false, frozen: false, overridden: false, ...over,
});
export const ALERTS = delta({ settings: { "checks.http_4xx_spike.enabled": { before: true, after: false }, "checks.http_5xx.min_ratio": { before: 0.05, after: 0.02 } } });

/** A check that plans one of each. */
export function planReport(over: Partial<RunReport> = {}): RunReport {
  const r = newReport("check", new Date("2026-12-27T11:00:00Z"), "0123456789abcdef0123456789abcdef01234567");
  const ops = Object.values(CHANGES);
  r.dropletFiles = 6;
  r.stages = [{ stage: "load", status: "ok" }];
  r.plans = [...new Set(ops.map((x) => x.module))].map((module) => ({ module, ops: ops.filter((x) => x.module === module), unchanged: 0, diagnostics: [] }));
  r.names = NAMES;
  r.infraUi = "https://infra.example.com/";
  r.monitoring = [ALERTS];
  r.diagnostics = [
    { level: "warning", code: "firewall-overlap", droplet: "db.example.com", file: "droplets/db.example.com.yaml", path: "firewall", message: "legacy firewall(s) old-default still cover this droplet." },
    { level: "warning", code: "oneuptime-invite-pending", message: "dana@example.com has not accepted the OneUptime invite yet" },
    { level: "warning", code: "cloudflare-awaiting-cutover", droplet: "shop.example.com", message: "blog.example.com: DNS A blog.example.com has no tool comment; not overwritten" },
    { level: "info", code: "note", message: "a note" },
  ];
  return { ...r, ...over };
}
