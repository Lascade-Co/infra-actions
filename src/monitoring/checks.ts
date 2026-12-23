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
  return out;
}
