// infra owners (F1.2e): the one-off edit that readies a data repo for owners (decisions 26, 29).
// Fake data only.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { main } from "../../src/cli.js";
import { checkConfig } from "../../src/checks/index.js";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import { addOwners } from "../../src/export/owners.js";
import { exampleFiles, tempDir } from "../helpers.js";

const D = (name: string) => `droplets/${name}.yaml`;
const HEADER = "# yaml-language-server: $schema=https://example.com/droplet.schema.json\n# Exported (example).\n";

/** The example account without its oneuptime section, and droplet files from before owners. */
async function before(): Promise<InfraFiles> {
  const ex = await exampleFiles();
  const account = ex["account.yaml"]!.replace(/\n(#.*\n)*oneuptime:\n(  .*\n)+/, "\n");
  const files: InfraFiles = { "account.yaml": account };
  for (const [k, v] of Object.entries(ex)) if (k.startsWith("profiles/")) files[k] = v;
  Object.assign(files, {
    // A public site with a brand hostname, block ssh with an inline comment, and a DRAFT comment block.
    [D("shop.example.com")]: `${HEADER}name: shop.example.com
env: prod
ssh:
  - admins
  - token:ci-prod   # CI deploys
web:
  hostnames: [shop.example.net]
  access:
    /:
      - everyone
    /admin:
      - staff
  health_path: /healthcheck/

# DRAFT from a snapshot: review before Phase 5.
swarm:
  cluster: shop
  role: manager
`,
    // Staff site, health path behind the login: monitors: [] (no owners).
    [D("admin-ui.example.com")]: `${HEADER}name: admin-ui.example.com
env: internal
ssh: [admins]
web:
  access:
    /:
      - staff
    /api/health:
      - ip:192.0.2.7/32`,
    // Staff site with an open /healthcheck/: its own name is fine.
    [D("beta.example.com")]: `${HEADER}name: beta.example.com
ssh:
- admins
web:
  access:
    /: [staff]
    /healthcheck/: [everyone]
`,
    // Staff site with a brand: /healthcheck/ is open on its own name only, so the brand monitor needs a login.
    [D("tools.example.net")]: `${HEADER}name: tools.example.net
ssh: [admins]
web:
  hostnames: [tools-brand.example.com]
  access:
    /: [staff]
    /healthcheck/: [everyone]
`,
    // An explicit monitor list whose only monitor needs a login: left as written.
    [D("reports.example.com")]: `${HEADER}name: reports.example.com
ssh: [admins]
web:
  access:
    /: [staff]
monitors:
  - hostname: reports.example.com
    path: /status
`,
    // Already has owners; one with monitors: []; one with health:; one with neither.
    [D("owned.example.com")]: `${HEADER}name: owned.example.com\nssh: [admins]\nowners: [shop-team]\nweb:\n  access:\n    /: [everyone]\n`,
    [D("quiet.example.com")]: `${HEADER}name: quiet.example.com\nssh: [admins]\nweb:\n  access:\n    /: [staff]\nmonitors: []\n`,
    [D("worker.example.com")]: `${HEADER}name: worker.example.com\nssh: [admins]\nhealth:\n  tcp: 5432\n`,
    [D("db.example.com")]: `${HEADER}name: db.example.com\nssh: [admins]\n`,
  });
  return files;
}

/** Removes the lines the tool adds, to compare with the original. */
const strip = (text: string) => text.replace(/^owners: \[admins\]\n|^owners:\n( *)- admins\n|^monitors: \[\]\n/gm, "");

describe("addOwners", () => {
  it("adds owners: [admins] to every droplet that gets a monitor, and monitors: [] to sites whose health path needs a login", async () => {
    const files = await before();
    const { files: out, notes } = addOwners(files);
    expect(Object.keys(out).sort()).toEqual([D("admin-ui.example.com"), D("beta.example.com"), D("shop.example.com"), D("tools.example.net"), D("worker.example.com")].sort());
    expect(notes.owners).toEqual(["beta.example.com", "shop.example.com", "tools.example.net", "worker.example.com"]);
    expect(notes.monitorsOff.map((m) => m.name)).toEqual(["admin-ui.example.com"]);
    expect(notes.monitorsOff[0]!.reasons[0]).toMatch(/^\/ on admin-ui\.example\.com needs a login/);
    expect(notes.alreadyOwned).toEqual(["owned.example.com"]);
    expect(notes.left.map((n) => n.name)).toEqual(["reports.example.com", "tools.example.net"]);
    expect(notes.left[0]!.reason).toContain("monitors: lists");
    expect(notes.left[1]!.reason).toContain("tools-brand.example.com");
  });

  it("inserts the lines next to ssh: and after web:, in the file's own style, and changes nothing else", async () => {
    const files = await before();
    const { files: out } = addOwners(files);
    expect(out[D("shop.example.com")]).toBe(
      files[D("shop.example.com")]!.replace("  - token:ci-prod   # CI deploys\n", "  - token:ci-prod   # CI deploys\nowners:\n  - admins\n"),
    );
    expect(out[D("beta.example.com")]).toBe(files[D("beta.example.com")]!.replace("- admins\n", "- admins\nowners:\n- admins\n"));
    expect(out[D("tools.example.net")]).toBe(files[D("tools.example.net")]!.replace("ssh: [admins]\n", "ssh: [admins]\nowners: [admins]\n"));
    // No trailing newline: one is added before the new line.
    expect(out[D("admin-ui.example.com")]).toBe(`${files[D("admin-ui.example.com")]}\nmonitors: []\n`);
    for (const [k, v] of Object.entries(out)) expect(strip(v), k).toBe(files[k]!.endsWith("\n") ? files[k] : `${files[k]}\n`);
    // The data is the original plus the one key.
    expect(parse(out[D("shop.example.com")]!)).toEqual({ ...parse(files[D("shop.example.com")]!), owners: ["admins"] });
  });

  it("leaves a checkout that loads, whose checks pass once the oneuptime section is added (but for what it reported)", async () => {
    const files = await before();
    const edited = { ...files, ...addOwners(files).files };
    const gated = {
      ...edited,
      "account.yaml": `${edited["account.yaml"]}oneuptime:\n  url: https://status.example.com\n  project_id: 00000000-0000-4000-8000-000000000201\n  mode: observe\n  team_id: 00000000-0000-4000-8000-000000000203\n`,
    };
    const r = loadInfraFiles(gated);
    expect(r.diagnostics).toEqual([]);
    const errors = checkConfig(r.config!).filter((d) => d.level === "error");
    expect(errors.map((d) => [d.code, d.droplet])).toEqual([
      ["owners-missing", "reports.example.com"],
      ["monitor-health-weak", "reports.example.com"],
      ["monitor-health-weak", "tools.example.net"],
    ]);
  });

  it("changes nothing on a second run", async () => {
    const files = await before();
    const edited = { ...files, ...addOwners(files).files };
    const again = addOwners(edited);
    expect(again.files).toEqual({});
    expect(again.notes.owners).toEqual([]);
    expect(again.notes.monitorsOff).toEqual([]);
  });

  it("refuses a checkout that doesn't load, or an account without the group", async () => {
    const files = await before();
    expect(() => addOwners({ ...files, [D("bad.example.com")]: "name: bad.example.com\n" })).toThrow(/does not load/);
    expect(() => addOwners(files, "operators")).toThrow(/no group "operators"/);
  });
});

describe("infra owners (CLI)", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("edits the files in place, prints counts only and writes the names to --out", async () => {
    const t = await tempDir();
    cleanup = t.cleanup;
    const files = await before();
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(join(t.dir, rel, ".."), { recursive: true });
      await writeFile(join(t.dir, rel), text);
    }
    const lines: string[] = [];
    const code = await main(["owners", t.dir, "--out", join(t.dir, "notes.md")], { stdout: (l) => lines.push(l), stderr: (l) => lines.push(l), env: {}, fetch: async () => { throw new Error("no network"); } });
    expect(code).toBe(0);
    expect(lines).toEqual(["infra owners: owners added 4 | monitors: [] added 1 | already owned 1 | left for a person 2"]);
    expect(await readFile(join(t.dir, D("worker.example.com")), "utf8")).toContain("owners: [admins]\nhealth:");
    const notes = await readFile(join(t.dir, "notes.md"), "utf8");
    expect(notes).toContain("admin-ui.example.com");
    expect(notes).toContain("reports.example.com");
  });

  it("fails without writing when the checkout doesn't load", async () => {
    const t = await tempDir();
    cleanup = t.cleanup;
    await mkdir(join(t.dir, "droplets"), { recursive: true });
    await writeFile(join(t.dir, "account.yaml"), "x: 1\n");
    const lines: string[] = [];
    const code = await main(["owners", t.dir], { stdout: (l) => lines.push(l), stderr: (l) => lines.push(l), env: {}, fetch: async () => { throw new Error("no network"); } });
    expect(code).toBe(1);
    expect(lines).toEqual(["infra owners: failed; pass --out <file> to see the details"]);
  });
});
