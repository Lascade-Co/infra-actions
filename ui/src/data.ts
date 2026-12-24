import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import type { Snapshot } from "../../src/snapshot/index.js";
import raw from "./generated/data.json";

export interface UiData {
  source: "infra" | "examples";
  files: InfraFiles; // account.yaml, droplets/*, profiles/** (incl. user-data), workers/*, monitoring/*, agent-releases/*
  commit: { sha: string; date: string } | null; // null for examples
  snapshot: Snapshot | null;
}

export const data = raw as unknown as UiData;

// The checkout as built, for suggestions and read-only manifests. Never the source of draft previews.
let built: { config: InfraConfig | undefined } | undefined;
export function builtConfig(): InfraConfig | undefined {
  if (!built) {
    try {
      built = { config: loadInfraFiles(data.files).config };
    } catch {
      built = { config: undefined };
    }
  }
  return built.config;
}

// Kept in its own module so pure code (and its tests) can use it without the baked data.
export { shortName } from "./names";
