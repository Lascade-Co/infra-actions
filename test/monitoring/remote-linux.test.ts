// Opt in explicitly with MONITORING_REMOTE_TEST_IMAGE=postgis/postgis:latest. No pulls, builds,
// networking, host services, or writable bind mounts. All node state is disposable container data.
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { REMOTE_BOOTSTRAP, REMOTE_SCRIPT } from "../../src/monitoring/remote-script.js";

const image = process.env.MONITORING_REMOTE_TEST_IMAGE;
describe.skipIf(!image)("isolated Linux node (shimmed systemd)", () => {
  let root: string;
  beforeAll(async () => {
    if (image !== "postgis/postgis:latest") throw new Error("Expected the locally cached Debian test image");
    root = await mkdtemp(join(tmpdir(), "infra-remote-linux-"));
    await writeFile(join(root, "remote.sh"), REMOTE_SCRIPT);
    await writeFile(join(root, "bootstrap"), REMOTE_BOOTSTRAP);
    for (const name of ["remote-linux-fixture.sh", "remote-systemctl.sh"]) {
      await copyFile(new URL(name, import.meta.url), join(root, name));
      await chmod(join(root, name), 0o755);
    }
    await chmod(root, 0o755);
  });
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  test.each(["install", "start-limit", "crash-loop", "boot-change", "helper-restart", "rollback", "disable",
    "credentials", "unsafe-ready", "overrides", "remove", "resume", "cloud-init", "cloud-init-recovery", "descriptors",
    "switch-evidence", "status-digest", "reload-status-race", "reload-byte-race", "pre-switch-ready",
    "wrong-running", "status-running", "late-config", "slow-units", "deploy-overrides", "late-deploy-guard", "reinstall"])("%s", async (scenario) => {
    const tmp = await mkdtemp(join(tmpdir(), "infra-remote-cid-"));
    const cid = join(tmp, "id");
    try {
      const stdout = execFileSync("docker", ["run", "--rm", "--network", "none", "--pull=never", "--cidfile", cid,
        "--mount", `type=bind,source=${root},target=/fixture,readonly`, "--entrypoint", "/bin/sh", image!,
        "/fixture/remote-linux-fixture.sh", scenario], { encoding: "utf8", timeout: 80_000, stdio: "pipe" });
      expect(stdout.trim()).toBe(`PASS ${scenario}`);
    } catch (err) {
      // Auto-removal handles normal exits. On a client timeout clean only the container we created.
      const id = (await readFile(cid, "utf8").catch(() => "")).trim();
      if (/^[a-f0-9]{64}$/.test(id)) {
        try { execFileSync("docker", ["rm", "-fv", id], { stdio: "pipe", timeout: 10_000 }); }
        catch (error) { if (!String(error).includes("No such container")) throw error; }
      }
      throw err;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 100_000);
});
