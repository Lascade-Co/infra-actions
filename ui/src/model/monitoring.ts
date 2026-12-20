// Read-only projection for both the map and the editor. The resolver, not the form,
// decides which checks and diagnostics are effective on each node.
import type { InfraConfig } from "../../../src/core/model.js";
import { resolveMonitoring, type EffectiveNode } from "../../../src/monitoring/resolve.js";
import type { MonitoringOverrides, ReleaseManifest } from "../../../src/monitoring/types.js";

interface SettingRow {
  path: string;
  value: string | boolean | number;
  source: "explicit" | "inherited" | "override" | "inactive" | "service root" | "fleet" | "default";
}

export interface MonitoringView {
  node: string;
  profile?: string;
  frozen: boolean;
  effective?: EffectiveNode;
  release?: ReleaseManifest;
  owners: string[];
  tracePending: boolean;
  rows: SettingRow[];
  notes: string[];
}

function child(obj: unknown, key: string): unknown {
  return obj && typeof obj === "object" && Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

function settingRows(node: EffectiveNode, input: MonitoringOverrides, config: InfraConfig): SettingRow[] {
  const profile = input.profile ? config.monitoringProfiles[input.profile] : undefined;
  const rows: SettingRow[] = [{ path: "mode", value: node.mode, source: input.mode ? "explicit" : "default" }];
  if (node.version) {
    const source = !input.agent ? "fleet" : config.account.monitoring ? "override" : "explicit";
    rows.push({ path: "agent.version", value: node.version, source });
  }
  function visit(settings: object, overrides: unknown, defaults: unknown, prefix = "") {
    for (const [key, value] of Object.entries(settings)) {
      const path = prefix + key;
      const local = child(overrides, key);
      const inherited = child(defaults, key);
      if (typeof value === "object") {
        visit(value, local, inherited, `${path}.`);
        continue;
      }
      // A local key wins even if it matches the profile (or is false). Linked
      // flapping policy and disabled dependencies are resolved outside that merge.
      const source = node.service !== node.node && path.startsWith("checks.flapping.") ? "service root"
        : local !== undefined ? (inherited === undefined ? "explicit" : "override")
        : inherited !== value ? "inactive" : "inherited";
      rows.push({ path, value, source });
    }
  }
  visit(node.settings, input, profile);
  return rows;
}

/** With a draft path, show just that droplet or consumers of that profile/fleet pin. */
export function monitoringViews(config: InfraConfig, path?: string): MonitoringView[] {
  const { nodes, diagnostics } = resolveMonitoring(config);
  const services = new Map(config.droplets.map(({ file }) => [file.name, file]));
  const views: MonitoringView[] = [];
  for (const { source, file } of config.droplets) {
    if (file.monitoring === undefined) continue;
    const input = typeof file.monitoring === "string" ? { profile: file.monitoring } : file.monitoring;
    const profile = input.profile;
    const effective = nodes.get(file.name);
    if (path && source !== path && !(profile && path === `monitoring/${profile}.yaml`) && !(path === "account.yaml" && effective?.needsAgent)) continue;
    views.push({
      node: file.name,
      profile,
      frozen: !!file.frozen,
      effective,
      release: effective?.version ? config.agentReleases[effective.version] : undefined,
      owners: effective ? services.get(effective.service)?.owners ?? [] : [],
      tracePending: effective?.settings.diagnostics.traces?.enabled === true,
      rows: effective ? settingRows(effective, input, config) : [],
      notes: diagnostics.filter((d) => d.file === source).map((d) => d.message),
    });
  }
  return views;
}
