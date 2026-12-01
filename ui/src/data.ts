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

// Kept in its own module so pure code (and its tests) can use it without the baked data.
export { shortName } from "./names";
