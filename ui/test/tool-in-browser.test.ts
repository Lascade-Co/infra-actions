// The tool's loader and checks (../src), run under the browser aliases from vite.config.ts. The test
// reads examples/infra with Node's own fs and path ("fs", "path": no "node:" prefix, so not aliased).
import { readdirSync, readFileSync } from "fs";
import * as aliasedCrypto from "node:crypto";
import * as aliasedFs from "node:fs";
import * as aliasedFsPromises from "node:fs/promises";
import * as aliasedPath from "node:path";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { checkConfig } from "../../src/checks/index.js";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import * as cryptoShim from "../src/shims/node-crypto";
import * as fsShim from "../src/shims/node-fs";
import * as fsPromisesShim from "../src/shims/node-fs-promises";
import * as pathShim from "../src/shims/node-path";

const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));

function readTree(root: string): InfraFiles {
  const files: InfraFiles = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const abs = join(entry.parentPath, entry.name);
    files[relative(root, abs).split(sep).join("/")] = readFileSync(abs, "utf8");
  }
  return files;
}

describe("tool in the browser", () => {
  // Vite falls back to the real module when an alias target does not resolve, so the test below
  // would pass on Node's own modules. This one fails unless every "node:" import reaches its shim.
  it("node: imports resolve to the browser shims", () => {
    expect(aliasedFs.readFileSync).toBe(fsShim.readFileSync);
    expect(aliasedFsPromises.readFile).toBe(fsPromisesShim.readFile);
    expect(aliasedPath.join).toBe(pathShim.join);
    expect(aliasedCrypto.createHash).toBe(cryptoShim.createHash);
  });

  it("loader and checks run on examples/infra under the browser aliases", () => {
    const result = loadInfraFiles(readTree(EXAMPLES));
    expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    const config = result.config!;
    expect(checkConfig(config).filter((d) => d.level === "error")).toEqual([]);
    expect(config.droplets.length).toBe(6);
  });
});
