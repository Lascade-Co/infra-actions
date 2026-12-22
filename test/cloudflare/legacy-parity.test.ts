// "No change to legacy behaviour without opt-in": a fleet with zero monitoring opt-ins, reusable
// non-human Access links, a Service Auth policy not named ci-deploy, a retired droplet, a frozen
// droplet and realistic API policy metadata must plan and apply exactly as the pre-branch
// reconciler did. legacy-parity.golden.json is the output of legacyFleet() run against the
// pre-branch code (infra-actions main at cc102a7, its own test/cloudflare/fake.ts), unedited.
// Synthetic data only.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { droplet, FakeCloudflare, run, testAccount } from "./fake.js";
import { legacyFleet, R_PROBE } from "./legacy-fleet.js";

const harness = { FakeCloudflare, droplet, testAccount, run };
const golden = JSON.parse(readFileSync(new URL("./legacy-parity.golden.json", import.meta.url), "utf8"));

describe("legacy parity: no installer evidence, no change", () => {
  it("plans, applies and writes exactly as the pre-branch reconciler for a realistic legacy fleet", async () => {
    const out = await legacyFleet(harness) as typeof golden;
    expect(out.diagnostics).toEqual([]);
    expect(out.failed).toEqual([]);
    expect(out).toEqual(golden);
  });

  it("a frozen legacy droplet with a reusable non-human link applies its people change and keeps the link", async () => {
    const out = await legacyFleet(harness, { frozenLink: true }) as typeof golden;
    expect(out.diagnostics).toEqual([]);
    expect(out.failed).toEqual([]);
    expect(out.skipped).toEqual([]);
    const put = (out.writes as Array<{ method: string; body?: { domain?: string; policies?: unknown[] } }>)
      .find((w) => w.method === "PUT" && w.body?.domain === "ssh-frozen.example.net");
    // Sent as a link (Fix 2: never copy a shared policy's expanded rules into an app-local one).
    expect(put?.body?.policies).toContainEqual({ id: R_PROBE, precedence: 2 });
  });
});
