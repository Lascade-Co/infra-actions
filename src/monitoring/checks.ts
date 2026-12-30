// PR checks also run in the browser. Never import the Node-only release verifier.
import type { Diagnostic } from "../core/diagnostics.js";
import { AGENT_RELEASES_DIR } from "../core/loader.js";
import type { InfraConfig } from "../core/model.js";
import { canonicalJson } from "./canonical.js";
import { resolveMonitoring, type EffectiveNode } from "./resolve.js";
import { displayName, workerService } from "./worker-contract.js";

export function checkMonitoringChange(base: InfraConfig, head: InfraConfig): Diagnostic[] {
  const out: Diagnostic[] = [];
  // Manifests are append-only, including unpinned releases. Removing one would
  // allow a later change to reintroduce the same version with a different digest.
  const releases = head.agentReleases ?? {};
  for (const [version, before] of Object.entries(base.agentReleases ?? {})) {
    const after = Object.hasOwn(releases, version) ? releases[version] : undefined;
    if (after && canonicalJson(before) === canonicalJson(after)) continue;
    out.push({
      level: "error", code: "agent-release-immutable", file: `${AGENT_RELEASES_DIR}/${version}.yaml`,
      message: `Reviewed agent release ${version} cannot be removed or changed. Add a new version for different digests or architectures`,
    });
  }

  const before = resolveMonitoring(base);
  const after = resolveMonitoring(head);
  const audience = (previous: EffectiveNode | undefined, next: EffectiveNode | undefined, at: Pick<Diagnostic, "file" | "droplet">) => {
    if (!previous || !next || (previous.ownerSetId === next.ownerSetId && previous.service === next.service)) return;
    out.push({
      level: "warning", code: "monitoring-audience", ...at,
      path: next.service === next.node ? "owners" : "monitoring.service",
      message: `Review monitoring audience: ${displayName(previous.service)} (owner set ${previous.ownerSetId}) → ${displayName(next.service)} (owner set ${next.ownerSetId})`,
    });
  };
  for (const { file, source } of head.droplets) audience(before.nodes.get(file.name), after.nodes.get(file.name), { file: source, droplet: file.name });
  for (const { file, source } of head.workers) {
    const service = workerService(file.name);
    audience(before.workers.get(service), after.workers.get(service), { file: source });
  }
  out.push(...hostnameMoves(head, before, after));
  return out;
}

type Resolved = Pick<ReturnType<typeof resolveMonitoring>, "nodes" | "workers">;

/**
 * Hostnames that go from one monitored service to another. The monitoring Worker holds the old owner's until its change is
 * live, so the new owner's starts an apply later, one more for each link of a chain (production.ts waitingClaims); in a circle none could ever start. Only
 * once a Worker is monitored: between droplets alone, nothing waits.
 */
function hostnameMoves(head: InfraConfig, before: Resolved, after: Resolved): Diagnostic[] {
  if (!before.workers.size && !after.workers.size) return [];
  const owners = ({ nodes, workers }: Resolved) => new Map([...nodes.values(), ...workers.values()].flatMap((n) => [n.node, ...n.hosts, ...(n.impliedHost === undefined ? [] : [n.impliedHost])].map((name) => [name, n.service] as const)));
  const old = owners(before), now = owners(after);
  /** new owner -> old owner -> what moves. */
  const moves = new Map<string, Map<string, string[]>>();
  for (const [name, to] of now) {
    const from = old.get(name);
    if (from === undefined || from === to) continue;
    const by = moves.get(to) ?? moves.set(to, new Map()).get(to)!;
    by.set(from, [...(by.get(from) ?? []), name]);
  }
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => from === to || (!seen.has(from) && !!seen.add(from) &&
    [...moves.get(from)?.keys() ?? []].some((next) => reaches(next, to, seen)));
  const files = new Map<string, Pick<Diagnostic, "file" | "droplet">>([...head.droplets.map(({ file, source }) => [file.name, { file: source, droplet: file.name }] as const),
    ...head.workers.map(({ file, source }) => [workerService(file.name), { file: source }] as const)]);
  return [...moves].flatMap(([to, by]) => [...by].map(([from, names]): Diagnostic => {
    const mine = displayName(to), theirs = displayName(from), one = names.length === 1;
    return reaches(from, to)
      ? { level: "error", code: "hostname-swap", ...files.get(to), message: `${mine} takes a hostname from ${theirs} while giving one up in the same change, in a circle, so none of them could go first: split it, and first remove one of the hostnames from its old owner` }
      : { level: "warning", code: "hostname-moves", ...files.get(to), message: `${names.join(", ")} ${one ? "moves" : "move"} here from ${theirs}: ${mine}'s monitoring takes ${one ? "it" : "them"} over once ${theirs} has let go of ${one ? "it" : "them"}, with the apply after this one at the earliest` };
  }));
}
