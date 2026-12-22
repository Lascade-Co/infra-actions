import { expect, it } from "vitest";
import { stringify } from "yaml";
import { checkChange } from "../../src/checks/index.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { ReleaseManifest } from "../../src/monitoring/types.js";
import { exampleFiles } from "../helpers.js";

const files = await exampleFiles();
const amd64 = { "linux-amd64": "a".repeat(64) };
const arm64 = { "linux-arm64": "b".repeat(64) };
const both = { ...amd64, ...arm64 };
function checkout(sha256?: ReleaseManifest["sha256"]) {
  const { config, diagnostics } = loadInfraFiles({
    ...files,
    ...(sha256 && { "agent-releases/1.2.3.yaml": stringify({ version: "1.2.3", sha256 }) }),
  });
  if (!config) throw new Error(JSON.stringify(diagnostics));
  return config;
}

it.each([
  ["removal", both, undefined],
  ["digest reuse", both, { ...amd64, "linux-arm64": "c".repeat(64) }],
  ["lost architecture", both, arm64],
  ["extra architecture", amd64, both],
  ["swapped architecture", amd64, arm64],
] as const)("prevents %s of a reviewed release even with no active monitoring", (_, before, after) => {
  expect(checkChange(checkout(before), checkout(after))).toContainEqual(expect.objectContaining({
    level: "error", file: "agent-releases/1.2.3.yaml", code: "agent-release-immutable",
  }));
});

it("allows new versions and ignores digest key order", () => {
  expect(checkChange(checkout(), checkout(both))).toEqual([]);
  expect(checkChange(checkout(both), checkout({ ...arm64, ...amd64 }))).toEqual([]);
});
