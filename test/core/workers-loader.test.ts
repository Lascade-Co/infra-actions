import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadInfraDir, loadInfraFiles } from "../../src/core/loader.js";
import { EXAMPLE_DIR, exampleWith, tempDir } from "../helpers.js";

/** The example checkout with site-web as its only Worker file, then `changes`. */
async function load(changes: Record<string, string | null>) {
  return loadInfraFiles(await exampleWith({ "workers/mail-engine.yaml": null, ...changes }));
}

const FILE = `name: site-web
repo: https://github.com/example-org/app
owners: [admins]
hostnames: [www.example.com]
access:
  "*":
    /: [everyone]
    /ops: [staff]
`;

describe("workers/", () => {
  it("loads a Worker with defaults", async () => {
    const { config } = await load({ "workers/site-web.yaml": FILE });
    expect(config!.workers).toEqual([{ source: "workers/site-web.yaml", file: {
      name: "site-web", repo: "https://github.com/example-org/app", owners: ["admins"], proxies: [], hostnames: ["www.example.com"],
      access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }, { path: "/ops", who: ["staff"] }] }],
      frozen: false } }]);
    expect(config!.account.cloudflare).toMatchObject({ protect_worker_previews: false, guards: { max_worker_deletes: 5 } });
  });
  it("loads previews, and leaves the field out without it", async () => {
    const { config } = await load({ "workers/site-web.yaml": `${FILE}previews: [www.example.com]\n` });
    expect(config!.workers[0]!.file.previews).toEqual(["www.example.com"]);
    expect((await load({ "workers/site-web.yaml": FILE })).config!.workers[0]!.file).not.toHaveProperty("previews");
  });
  it.each(["true", "[]", "[www.example.com, www.example.com]", '["*.example.com"]'])("rejects previews: %s", async (value) => {
    const { diagnostics } = await load({ "workers/site-web.yaml": `${FILE}previews: ${value}\n` });
    expect(diagnostics.filter((d) => d.level === "error").map((d) => d.code)).toContain("schema");
  });
  const NEW = FILE.replace("hostnames: [www.example.com]", "hostname: www.example.com");
  const codesOf = async (text: string) => (await load({ "workers/site-web.yaml": text })).diagnostics.filter((d) => d.level === "error").map((d) => d.code);
  it("loads hostname, proxies and staging", async () => {
    const { config } = await load({ "workers/site-web.yaml": `${NEW}proxies: [config.example.net]\nstaging:\n  tokens: [etl]\n  public_paths: [/.well-known/oauth-protected-resource/mcp]\n` });
    expect(config!.workers[0]!.file).toMatchObject({
      hostname: "www.example.com", hostnames: [], proxies: ["config.example.net"],
      staging: { tokens: ["etl"], public_paths: ["/.well-known/oauth-protected-resource/mcp"] },
    });
    const plain = (await load({ "workers/site-web.yaml": NEW })).config!.workers[0]!.file;
    expect(plain).toMatchObject({ hostname: "www.example.com", proxies: [], hostnames: [] });
    expect(plain).not.toHaveProperty("staging");
  });
  it("loads claude_connector, and leaves the field out without it", async () => {
    expect((await load({ "workers/site-web.yaml": `${NEW}claude_connector: true\n` })).config!.workers[0]!.file.claude_connector).toBe(true);
    expect((await load({ "workers/site-web.yaml": NEW })).config!.workers[0]!.file).not.toHaveProperty("claude_connector");
  });
  it.each([
    ["proxies", `${NEW}claude_connector: true\nproxies: [config.example.net]\n`, /can't stand beside proxies/],
    ["the old hostnames", `${FILE}claude_connector: true\n`, /needs hostname/],
    ["false", `${NEW}claude_connector: false\n`, /must be true/],
  ])("refuses claude_connector with %s", async (_, text, message) => {
    expect((await load({ "workers/site-web.yaml": text })).diagnostics.filter((d) => d.level === "error").map((d) => d.message).join()).toMatch(message);
  });
  it("refuses hostname beside the old hostnames", async () => {
    expect(await codesOf(`${NEW}hostnames: [example.com]\n`)).toEqual(["worker-hostname-both"]);
  });
  it.each([
    ["previews beside hostname", `${NEW}previews: [www.example.com]\n`],
    ["proxies beside the old hostnames", `${FILE}proxies: [example.net]\n`],
    ["staging beside the old hostnames", `${FILE}staging: { tokens: [etl] }\n`],
    ["hostname without access", NEW.split("access:")[0]!],
    ["an empty staging", `${NEW}staging: {}\n`],
    ["a list as hostname", NEW.replace("hostname: www.example.com", "hostname: [www.example.com]")],
    ...["/", "/admin", "/.well-known", "/.well-known/", "/.well-known/../admin", "/.well-known/*", "/.well-known/a%2Fb", "/.well-known/a//b", "/.well-known/a/"].map((p) => [`public path ${p}`, `${NEW}staging: { public_paths: ["${p}"] }\n`]),
  ])("refuses %s", async (_, text) => {
    expect(await codesOf(text!)).toEqual(["schema"]);
  });
  it("workers/ is optional", async () => {
    expect((await load({ "workers/site-web.yaml": null })).config!.workers).toEqual([]);
    expect((await load({ "workers/site-web.yaml": null, "workers/README.md": "# x\n", "workers/.gitkeep": "" })).diagnostics.filter((d) => d.file?.startsWith("workers/"))).toEqual([]);
  });
  it.each([
    ["other-name.yaml", FILE, "file-name"],
    ["site-web.yaml", FILE.replace("owners: [admins]\n", ""), "schema"],
    ["site-web.yaml", FILE.split("access:")[0]!, "schema"],
    ["site-web.yaml", FILE.replace("/: [everyone]\n    ", ""), "web-access-root"],
    ["site-web.yaml", FILE.replace("/ops", "/a//b"), "web-access-path"],
    ["site-web.yaml", FILE + "routes: []\n", "schema"],
    ["site-web.yaml", FILE.split("access:")[0] + "access: manual\n", "schema"],
    ["sub/site-web.yaml", FILE, "layout"],
  ])("rejects %s (%#)", async (name, text, code) => {
    const { diagnostics } = await load({ "workers/site-web.yaml": null, [`workers/${name}`]: text });
    expect(diagnostics.filter((d) => d.level === "error").map((d) => d.code)).toContain(code);
  });
  it.each(["*", "*.example.com"])("explains an unquoted %s", async (p) => {
    const { diagnostics } = await load({ "workers/site-web.yaml": FILE.replace('"*"', p) });
    expect(diagnostics.some((d) => d.code === "yaml" && d.message.includes(`put quotes around it: "${p}"`))).toBe(true);
  });
  it("accepts a Worker with no hostname", async () => {
    const { config } = await load({ "workers/site-web.yaml": "name: site-web\nrepo: https://github.com/example-org/app\nowners: [admins]\n" });
    expect(config!.workers[0]!.file).toMatchObject({ hostnames: [], access: [] });
  });
  it("keeps access written without hostnames, for a later check to report", async () => {
    const { config } = await load({ "workers/site-web.yaml": FILE.replace("hostnames: [www.example.com]\n", "") });
    expect(config!.workers[0]!.file.hostnames).toEqual([]);
    expect(config!.workers[0]!.file.access.map((b) => b.pattern)).toEqual(["*"]);
  });
  it("names the block in a path error, and sorts Workers by name", async () => {
    const noRoot = await load({ "workers/site-web.yaml": FILE.replace("/: [everyone]\n    ", "") });
    expect(noRoot.diagnostics).toContainEqual(expect.objectContaining({ code: "web-access-root", path: 'access["*"]', message: expect.stringContaining('access["*"] needs "/"') }));
    expect(noRoot.diagnostics.every((d) => d.droplet === undefined)).toBe(true);
    const two = await load({ "workers/a-web.yaml": "name: a-web\nrepo: https://github.com/example-org/app\nowners: [admins]\n", "workers/site-web.yaml": FILE });
    expect(two.config!.workers.map((w) => w.file.name)).toEqual(["a-web", "site-web"]);
  });
  it("refuses a regular file named workers, which would otherwise load as no Workers", async () => {
    const { dir, cleanup } = await tempDir();
    try {
      await writeFile(join(dir, "workers"), FILE);
      const { diagnostics } = await loadInfraDir(dir);
      expect(diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "layout", file: "workers" }));
    } finally {
      await cleanup();
    }
  });
  it("keeps monitoring as written, and leaves it out when the file has none", async () => {
    const long = { profile: "worker", mode: "shadow", checks: { scheduled_job: { failures: 1 } } };
    const file = async (monitoring?: unknown) =>
      (await load({ "workers/site-web.yaml": FILE + (monitoring ? `monitoring: ${JSON.stringify(monitoring)}\n` : "") })).config!.workers.find((w) => w.file.name === "site-web")!.file;
    expect((await file("worker")).monitoring).toBe("worker");
    expect((await file(long)).monitoring).toEqual(long);
    expect(await file()).not.toHaveProperty("monitoring");
  });
  it.each([
    ["an unknown tag", "monitoring: !profile worker\n"],
    ["a merge", "monitoring:\n  !!merge <<: { profile: worker }\n"],
    ["a merged monitoring key", "!!merge <<: { monitoring: worker }\n"],
  ])("refuses %s in monitoring, as in a droplet file", async (_what, text) => {
    const { diagnostics } = await load({ "workers/site-web.yaml": FILE + text });
    expect(diagnostics.filter((d) => d.level === "error").map((d) => [d.code, d.file])).toEqual([["yaml", "workers/site-web.yaml"]]);
  });
  it("still reads a tag or a merge in a file without monitoring", async () => {
    const { config } = await load({ "workers/site-web.yaml": FILE + "description: !note hello\n!!merge <<: { frozen: true }\n" });
    expect(config!.workers.find((w) => w.file.name === "site-web")!.file).toMatchObject({ description: "hello", frozen: true });
  });
  it("is read from disk too", async () => {
    // EXAMPLE_DIR holds two Worker files; loadInfraFiles alone would not notice a missing folder in readInfraDir
    expect((await loadInfraDir(EXAMPLE_DIR)).config!.workers.map((w) => w.file.name)).toEqual(["mail-engine", "site-web"]);
  });
});
