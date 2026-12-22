// Offline comparison of intent, never observed state or an instruction to grant access.
import type { DropletFile, EnvName, InfraConfig } from "../core/model.js";
import { INSTALLER_TOKEN, resolveMonitoring, type EffectiveNode } from "./resolve.js";
import type { MonitoringMode, Severity } from "./types.js";

type Setting = boolean | number | Severity;

export interface MonitoringDelta {
  node: string;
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

function pinned(node: EffectiveNode | undefined, file: DropletFile | undefined): boolean {
  return !!node?.needsAgent && typeof file?.monitoring === "object" && !!file.monitoring.agent;
}

/** Like Cloudflare, compare resolved principals, including aliases across revisions.
 * These IDs must never enter the delta or the output. */
function explicitGrant(config: InfraConfig, file: DropletFile | undefined, id: string): boolean {
  const tokens = config.account.cloudflare.service_tokens;
  return !!file?.ssh.some((entry) => {
    if (!entry.startsWith("token:")) return false;
    const key = entry.slice("token:".length);
    return Object.hasOwn(tokens, key) && tokens[key]?.toLowerCase() === id;
  });
}

/** Resolve both complete checkouts: a profile, group, service root or fleet pin can affect unedited files. */
export function previewMonitoring(base: InfraConfig | undefined, head: InfraConfig): MonitoringDelta[] {
  const previous = base && resolveMonitoring(base).nodes;
  const current = resolveMonitoring(head).nodes;
  const oldFiles = new Map(base?.droplets.map(({ file }) => [file.name, file]));
  const files = new Map(head.droplets.map(({ file }) => [file.name, file]));
  const fleetChanged = base?.account.monitoring?.agent.version !== head.account.monitoring?.agent.version;
  const deltas: MonitoringDelta[] = [];
  const candidates = new Set(current.keys());
  for (const file of oldFiles.values()) if (file.monitoring !== undefined) candidates.add(file.name);
  for (const node of [...candidates].sort()) {
    const before = previous?.get(node), after = current.get(node);
    const oldFile = oldFiles.get(node), file = files.get(node);
    // An invalid head is a check error, not a request to uninstall. An unresolved
    // base is not proof that this is a first install either.
    if (!after && file?.monitoring !== undefined) continue;
    const unknown = !base || (!before && oldFile?.monitoring !== undefined);
    const frozen = file?.frozen ?? oldFile?.frozen ?? false;
    const overridden = pinned(after, file);
    const oldEnv = before && oldFile?.env, newEnv = after && file?.env;
    const changedPaths: string[] = [];
    const settings: MonitoringDelta["settings"] = {};
    let installer: MonitoringDelta["installer"] = "unknown";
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
      for (const key of ["hosts", "workloads"] as const) {
        if (JSON.stringify(before?.[key] ?? []) !== JSON.stringify(after?.[key] ?? [])) changedPaths.push(key);
      }
      if (!changedPaths.length && !(fleetChanged && overridden)) continue;
    }
    deltas.push({
      node, service: after?.service ?? before?.service, oldService: before?.service,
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
