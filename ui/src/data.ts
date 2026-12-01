import type { AccountConfig } from "../../src/core/model.js";
import type { InfraFiles } from "../../src/core/loader.js";
import type { Snapshot } from "../../src/snapshot/index.js";
import raw from "./generated/data.json";

export interface UiData {
  source: "infra" | "examples";
  files: InfraFiles; // account.yaml, droplets/*, profiles/** (incl. user-data)
  commit: { sha: string; date: string } | null; // null for examples
  snapshot: Snapshot | null;
}

export const data = raw as unknown as UiData;

/** Strips "." + account.email_domain when it ends the name. */
export function shortName(name: string, account: AccountConfig): string {
  const suffix = `.${account.email_domain}`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}
