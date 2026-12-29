// owners: (decision 26): who may be listed, and that an opted-in service must have them.

import { describe, expect, it } from "vitest";
import { checkConfig } from "../../src/checks/index.js";
import type { Diagnostic } from "../../src/core/diagnostics.js";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import { EDGE_PROFILE, exampleWith } from "../helpers.js";

const f = (name: string) => `droplets/${name}.yaml`;
const pick = (ds: Diagnostic[]) => ds.map(({ level, code, file, path, droplet }) => ({ level, code, file, path, droplet }));

/** The account.yaml oneuptime section removed (and its comment), as in a repo that has none yet. */
function ungated(files: InfraFiles): InfraFiles {
  const acc = files["account.yaml"]!.replace(/\n(#.*\n)*oneuptime:\n(  .*\n)+/, "\n");
  if (acc.includes("oneuptime")) throw new Error("fixture: oneuptime section not removed");
  return { ...files, "account.yaml": acc };
}

async function config(changes: Record<string, string | null> = {}, opts: { gated?: boolean } = {}): Promise<InfraConfig> {
  const files = await exampleWith(changes);
  const r = loadInfraFiles(opts.gated === false ? ungated(files) : files);
  if (!r.config) throw new Error(`fixture does not load: ${JSON.stringify(r.diagnostics)}`);
  return r.config;
}

const site = (name: string, ...lines: string[]) => [`name: ${name}`, "repo: https://github.com/example-org/app", "env: prod", "ssh: [admins]", ...lines].join("\n") + "\n";

describe("owners (decision 26)", () => {
  it("accepts groups and emails in the account's domain", async () => {
    const c = await config({ [f("x.example.com")]: site("x.example.com", "owners: [admins, Tools-Owner@example.com]") });
    expect(checkConfig(c)).toEqual([]);
  });

  it("always rejects an unknown group, an email outside email_domain and staff, everyone, token: and ip: (also without the oneuptime section)", async () => {
    for (const gated of [true, false]) {
      const c = await config(
        { [f("x.example.com")]: site("x.example.com", "owners: [nobody, someone@example.org, staff, everyone, token:ci-prod, ip:192.0.2.1, admins]") },
        { gated },
      );
      const ds = checkConfig(c);
      expect(pick(ds), `gated ${gated}`).toEqual([
        { level: "error", code: "unknown-group", file: f("x.example.com"), path: "owners[0]", droplet: "x.example.com" },
        { level: "error", code: "email-domain", file: f("x.example.com"), path: "owners[1]", droplet: "x.example.com" },
        { level: "error", code: "owners-not-person", file: f("x.example.com"), path: "owners[2]", droplet: "x.example.com" },
        { level: "error", code: "owners-not-person", file: f("x.example.com"), path: "owners[3]", droplet: "x.example.com" },
        { level: "error", code: "owners-not-person", file: f("x.example.com"), path: "owners[4]", droplet: "x.example.com" },
        { level: "error", code: "owners-not-person", file: f("x.example.com"), path: "owners[5]", droplet: "x.example.com" },
      ]);
      expect(ds[2]!.message).toContain("staff can't own a droplet");
      expect(ds[5]!.message).toContain("ip:192.0.2.1");
    }
  });

  it("an opted-in service without owners is refused, with or without the oneuptime section", async () => {
    for (const gated of [true, false]) {
      const c = await config(
        { "monitoring/web.yaml": EDGE_PROFILE, [f("x.example.com")]: site("x.example.com", "web:", "  access:", "    /: [everyone]", "monitoring: web") },
        { gated },
      );
      expect(pick(checkConfig(c)), `gated ${gated}`).toEqual([
        { level: "error", code: "monitoring-owners", file: f("x.example.com"), path: "owners", droplet: "x.example.com" },
      ]);
    }
  });

  it("a site that is not opted in needs neither owners nor a health path open without a login", async () => {
    for (const gated of [true, false]) {
      const c = await config(
        { [f("x.example.com")]: site("x.example.com", "web:", "  hostnames: [x.example.net]", "  health_path: /admin/health", "  access:", "    /: [everyone]", "    /admin: [staff]") },
        { gated },
      );
      expect(checkConfig(c), `gated ${gated}`).toEqual([]);
    }
  });
});
