import { createHash } from "node:crypto";
import { validateMonitoringSettings } from "../core/schema.js";
import type { MonitoringMode, Settings } from "./types.js";
import { canonicalJson } from "./canonical-json.js";
export { canonicalJson };

export interface ConfigHashInput {
  v: 1;
  version?: string;
  mode: MonitoringMode;
  service: string;
  node: string;
  credentialGeneration: number;
  workloads: string[];
  settings: Settings;
}

/** Project the resolved public fields explicitly: callers can have additional
 * deployment metadata, credentials or a previous hash on the same object. */
export function configHash(input: ConfigHashInput): string {
  const { v, version, mode, service, node, credentialGeneration, workloads, settings } = input;
  if (v !== 1 || !Number.isSafeInteger(credentialGeneration) || credentialGeneration < 0 || validateMonitoringSettings(settings).length) {
    throw new TypeError("Invalid public monitoring configuration");
  }
  const json = canonicalJson({ v, ...(version !== undefined ? { version } : {}), mode, service, node, credentialGeneration, workloads, settings });
  return createHash("sha256").update(json).digest("hex");
}
