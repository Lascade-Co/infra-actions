// "fs", not "node:fs": the latter is aliased to a browser shim (vite.config.ts).
import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

describe("wrangler.jsonc", () => {
  it("ships code only: no hostnames and no other public address", () => {
    const c = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
    expect(c).toEqual({ name: "infra-ui", compatibility_date: "2026-12-17", workers_dev: false, preview_urls: false, main: "worker/index.ts", assets: { directory: "./dist", binding: "ASSETS", run_worker_first: ["/api/*"] } });
  });
});
