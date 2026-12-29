// `web.health_path` and `web.health_accept_app_404` in a droplet file are deprecated: still accepted,
// ignored entirely, no diagnostic, so the files that have them keep loading until they are cleaned
// up. Fake data only.

import { describe, expect, it } from "vitest";
import { checkConfig } from "../../src/checks/index.js";
import { buildDesired } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { exampleWith, observedDroplet } from "../helpers.js";

const BASE = "name: x.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nowners: [admins]\nweb:\n  access:\n    /: [everyone]\n    /admin: [staff]\n";

async function load(extra: string) {
  const { config, diagnostics } = loadInfraFiles(await exampleWith({ "droplets/x.example.com.yaml": BASE + extra }));
  expect(diagnostics).toEqual([]);
  expect(checkConfig(config!)).toEqual([]);
  const file = config!.droplets.find((d) => d.file.name === "x.example.com")!.file;
  const desired = buildDesired(config!, [observedDroplet("x.example.com")]).droplets.find((d) => d.name === "x.example.com")!;
  return { file, desired };
}

describe("droplet keys web.health_path and web.health_accept_app_404 (deprecated, ignored)", () => {
  it.each([
    ["the default path", "  health_path: /healthcheck/\n"],
    ["a path behind a login", "  health_path: /admin/health\n"],
    ["both", "  health_path: /\n  health_accept_app_404: true\n"],
  ])("%s loads without a diagnostic and leaves no trace", async (_name, extra) => {
    const plain = await load("");
    const res = await load(extra);
    expect(res.file).toEqual(plain.file);
    expect(res.desired).toEqual(plain.desired);
  });
});
