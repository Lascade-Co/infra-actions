// Offline comparison of intent, never observed state or an instruction to grant access.
import type { DropletFile, EnvName, InfraConfig, WorkerFile } from "../core/model.js";
import { INSTALLER_TOKEN, resolveMonitoring, sameHosts, type EffectiveNode } from "./resolve.js";
import type { MonitoringMode, Severity } from "./types.js";
import { workerService } from "./worker-contract.js";

type Setting = boolean | number | Severity;

export interface MonitoringDelta {
  node: string;
  /** What people call it, when that is not `node`: a Worker's own name. */
  label?: string;
  /** The head service, or the former service on opt-out. Absent if neither resolved. */
  service?: string;
  oldService?: string;
  kind: "added" | "changed" | "removed" | "exempt" | "unknown";
  changedPaths: string[];
  /** Only changed, schema-checked switches, thresholds and severities. No selectors or payloads. */
  settings: Record<string, { before?: Setting; after?: Setting }>;
  oldPin?: string;
  newPin?: string;
  oldMode?: MonitoringMode;
  newMode?: MonitoringMode;
  oldOwnerSetId?: string;
  newOwnerSetId?: string;
  oldEnv?: EnvName;
  newEnv?: EnvName;
  installer: "add" | "remove" | "replace" | "retain" | "unchanged" | "unknown";
  /** A replacement must leave an independently named grant for the old identity alone. */
  retainPrevious?: boolean;
  /** Traces are expected, but only a separate app deploy can enable them. */
  pending: boolean;
  frozen: boolean;
  /** An effective droplet version pin takes precedence over the fleet pin. */
  overridden: boolean;
}

function settingsOf(node?: EffectiveNode): Map<string, Setting> {
  const values = new Map<string, Setting>();
  function visit(path: string, value: unknown) {
    if (typeof value === "number" || typeof value === "boolean" || value === "minor" || value === "major" || value === "critical") {
      values.set(path, value);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(path ? `${path}.${key}` : key, child);
    }
  }
  // The resolver returned a closed settings object, not the raw droplet or profile.
  visit("", node?.settings);
  return values;
}

type File = DropletFile | WorkerFile;

function pinned(node: EffectiveNode | undefined, file: File | undefined): boolean {
  return !!node?.needsAgent && typeof file?.monitoring === "object" && !!file.monitoring.agent;
}

/** Like Cloudflare, compare resolved principals, including aliases across revisions.
 * These IDs must never enter the delta or the output. */
function explicitGrant(config: InfraConfig, file: File | undefined, id: string): boolean {
  const tokens = config.account.cloudflare.service_tokens;
  return !!file && "ssh" in file && file.ssh.some((entry) => {
    if (!entry.startsWith("token:")) return false;
    const key = entry.slice("token:".length);
    return Object.hasOwn(tokens, key) && tokens[key]?.toLowerCase() === id;
  });
}

const envOf = (file: File | undefined): EnvName | undefined => (file && "env" in file ? file.env : undefined);

/** Resolve both complete checkouts: a profile, group, service root or fleet pin can affect unedited files. */
export function previewMonitoring(base: InfraConfig | undefined, head: InfraConfig): MonitoringDelta[] {
  const previous = base && resolveMonitoring(base), current = resolveMonitoring(head);
  const droplets = (config?: InfraConfig) => new Map<string, File>(config?.droplets.map(({ file }) => [file.name, file]));
  // A Worker goes by its service name, as everywhere past its file, so it can't meet a droplet.
  const workers = (config?: InfraConfig) => new Map<string, File>(config?.workers.map(({ file }) => [workerService(file.name), file]));
  return [
    ...compare(base, head, previous?.nodes, current.nodes, droplets(base), droplets(head)),
    ...compare(base, head, previous?.workers, current.workers, workers(base), workers(head)),
  ];
}

function compare(base: InfraConfig | undefined, head: InfraConfig, previous: ReadonlyMap<string, EffectiveNode> | undefined,
  current: ReadonlyMap<string, EffectiveNode>, oldFiles: ReadonlyMap<string, File>, files: ReadonlyMap<string, File>): MonitoringDelta[] {
  const fleetChanged = base?.account.monitoring?.agent.version !== head.account.monitoring?.agent.version;
  const deltas: MonitoringDelta[] = [];
  const candidates = new Set(current.keys());
  for (const [node, file] of oldFiles) if (file.monitoring !== undefined) candidates.add(node);
  for (const node of [...candidates].sort()) {
    const before = previous?.get(node), after = current.get(node);
    const oldFile = oldFiles.get(node), file = files.get(node);
    // An invalid head is a check error, not a request to uninstall. An unresolved
    // base is not proof that this is a first install either.
    if (!after && file?.monitoring !== undefined) continue;
    const unknown = !base || (!before && oldFile?.monitoring !== undefined);
    const frozen = file?.frozen ?? oldFile?.frozen ?? false;
    const overridden = pinned(after, file);
    const oldEnv = before && envOf(oldFile), newEnv = after && envOf(file);
    const name = (file ?? oldFile)!.name;
    const changedPaths: string[] = [];
    const settings: MonitoringDelta["settings"] = {};
    // Nothing is ever installed on a Worker.
    let installer: MonitoringDelta["installer"] = name === node ? "unknown" : "unchanged";
    let retainPrevious = false;
    if (!unknown) {
      const oldId = before?.needsAgent ? base.account.cloudflare.service_tokens[INSTALLER_TOKEN]?.toLowerCase() : undefined;
      const newId = after?.needsAgent ? head.account.cloudflare.service_tokens[INSTALLER_TOKEN]?.toLowerCase() : undefined;
      installer = "unchanged";
      if (oldId !== newId) {
        changedPaths.push("installer");
        if (oldId && newId) {
          installer = "replace";
          retainPrevious = explicitGrant(head, file, oldId);
        } else if (oldId) installer = explicitGrant(head, file, oldId) ? "retain" : "remove";
        else if (newId) installer = explicitGrant(base, oldFile, newId) ? "retain" : "add";
      }
      const a = settingsOf(before), b = settingsOf(after);
      for (const path of new Set([...a.keys(), ...b.keys()])) {
        if (a.get(path) === b.get(path)) continue;
        changedPaths.push(path);
        settings[path] = { before: a.get(path), after: b.get(path) };
      }
      if (before?.service !== after?.service) changedPaths.push("service");
      if (before?.mode !== after?.mode) changedPaths.push("mode");
      if (before?.ownerSetId !== after?.ownerSetId) changedPaths.push("owners");
      if (before?.version !== after?.version) changedPaths.push("agent.version");
      if (pinned(before, oldFile) !== overridden) changedPaths.push("agent.override");
      if (oldEnv !== newEnv) changedPaths.push("env");
      if (before && after && oldFile?.frozen !== frozen) changedPaths.push("frozen");
      if (!sameHosts(before, after)) changedPaths.push("hosts");
      if (JSON.stringify(before?.workloads ?? []) !== JSON.stringify(after?.workloads ?? [])) changedPaths.push("workloads");
      if (!changedPaths.length && !(fleetChanged && overridden)) continue;
    }
    deltas.push({
      node, ...(name === node ? {} : { label: name }), service: after?.service ?? before?.service, oldService: before?.service,
      kind: unknown ? "unknown" : !before ? "added" : !after ? "removed" : changedPaths.length ? "changed" : "exempt",
      changedPaths: changedPaths.sort(), settings,
      oldPin: before?.version, newPin: after?.version,
      oldMode: before?.mode, newMode: after?.mode,
      oldOwnerSetId: before?.ownerSetId, newOwnerSetId: after?.ownerSetId,
      oldEnv, newEnv,
      installer, ...(retainPrevious ? { retainPrevious } : {}),
      pending: !!after?.settings.diagnostics.traces?.enabled,
      frozen, overridden,
    });
  }
  return deltas;
}
