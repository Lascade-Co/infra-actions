// `monitors:` in a droplet file is deprecated: still accepted, ignored entirely, no diagnostic, so
// the files that have it keep loading until they are cleaned up. Fake data only.

import { describe, expect, it } from "vitest";
import { checkConfig } from "../../src/checks/index.js";
import { buildDesired } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { exampleWith, observedDroplet } from "../helpers.js";

const BASE = "name: x.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nowners: [admins]\nweb:\n  access:\n    /: [staff]\n";

async function load(extra: string) {
  const { config, diagnostics } = loadInfraFiles(await exampleWith({ "droplets/x.example.com.yaml": BASE + extra }));
  expect(diagnostics).toEqual([]);
  expect(checkConfig(config!)).toEqual([]);
  const file = config!.droplets.find((d) => d.file.name === "x.example.com")!.file;
  const desired = buildDesired(config!, [observedDroplet("x.example.com")]).droplets.find((d) => d.name === "x.example.com")!;
  return { file, desired };
}

describe("droplet key monitors: (deprecated, ignored)", () => {
  it.each([
    ["an empty list", "monitors: []\n"],
    ["a full entry", "monitors:\n  - type: http\n    hostname: x.example.com\n    path: /healthz\n    accept_app_404: true\n"],
    ["a hostname the droplet doesn't serve", "monitors:\n  - hostname: other.example.com\n"],
  ])("%s loads without a diagnostic and leaves no trace", async (_name, extra) => {
    const plain = await load("");
    const res = await load(extra);
    expect(res.file).toEqual(plain.file);
    expect(res.file).not.toHaveProperty("monitors");
    expect(res.desired).toEqual(plain.desired);
    for (const key of ["monitors", "healthMonitor"]) expect(res.desired).not.toHaveProperty(key);
  });
});
